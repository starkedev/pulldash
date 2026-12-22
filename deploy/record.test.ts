import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the recorder drives the local app and returns only finalized video bytes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "recorder-"));
  try {
    await copyFile(
      join(import.meta.dir, "record.mjs"),
      join(cwd, "record.mjs")
    );
    const module = join(cwd, "node_modules/playwright");
    await mkdir(module, { recursive: true });
    // A private module double keeps the test independent of installed browsers.
    await writeFile(
      join(module, "index.js"),
      `
      const actions = [];
      const page = {
        goto: async url => { actions.push(["open",url]); return {ok:()=>true}; },
        locator: target => ({
          click: async () => actions.push(["click",target]),
          fill: async text => actions.push(["fill",target,text]),
          waitFor: async opts => actions.push(["waitFor",target,opts.state]),
        }),
        waitForTimeout: async () => {},
        screencast: {
          start: async ({path}) => {page.path=path;actions.push(["start"])},
          showActions: async () => {},
          stop: async () => Bun.write(page.path, JSON.stringify(actions)),
        },
      };
      export const chromium = {launch: async () => ({
        newContext: async ({storageState}) => (storageState && actions.push(["session",storageState]), {
          setDefaultTimeout(){},
          addInitScript: async () => {},
          newPage: async () => page,
          close: async () => {},
        }),
        close: async () => {},
      })};
    `
    );
    const run = (path: string) =>
      Bun.spawnSync([process.execPath, "record.mjs"], {
        cwd,
        env: {
          ...process.env,
          TMPDIR: cwd,
          RECORD_ORIGIN:
            "http://demo.localhost:4173 http://login.localhost:4173",
          RECORD_STORAGE_STATE: '{"cookies":["demo"]}',
        },
        stdin: Buffer.from(
          JSON.stringify([
            ["open", path],
            ["waitFor", "#ready"],
            ["fill", "input", "Demo"],
            ["click", "button"],
            ["waitFor", "#result"],
          ])
        ),
        stdout: "pipe",
        stderr: "pipe",
      });
    const result = run("/settings");
    expect(result.exitCode).toBe(0);
    expect(
      JSON.parse(Buffer.from(result.stdout.toString(), "base64").toString())
    ).toEqual([
      ["session", { cookies: ["demo"] }],
      ["open", "http://demo.localhost:4173/settings"],
      ["waitFor", "#ready", "visible"],
      ["start"],
      ["fill", "input", "Demo"],
      ["click", "button"],
      ["waitFor", "#result", "visible"],
    ]);
    expect(run("http://login.localhost:4173/").exitCode).toBe(0);
    const outside = run("//example.invalid/");
    expect(outside.exitCode).not.toBe(0);
    expect(outside.stdout.length).toBe(0);
    expect(outside.stderr.toString()).toContain("Expected a local app path");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a Stayble recording starts from the staging seed, and not without it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stayble-seed-"));
  try {
    const log = join(dir, "log");
    const write = async (path: string, text: string) => {
      await mkdir(join(dir, path, ".."), { recursive: true });
      await writeFile(join(dir, path), text, { mode: 0o755 });
    };
    for (const path of ["stayble/bun.lock", "work/bun.lock"])
      await write(path, "lock");
    for (const path of [
      "stayble/node_modules/a",
      "stayble/web/node_modules/a",
      "stayble/api/index.ts",
      "work/web/src/lib/api/index.ts",
    ])
      await write(path, "");
    await write(
      "stayble/seed-commands.tsv",
      "tenant\tcreate\tkowhai\tKōwhai Kennels & Cattery\t*\ntenant\tseed-data\tkowhai\n"
    );
    // Stand-ins for the server and Node log how they were called.
    await write(
      "stayble/server",
      `#!/bin/sh
printf '%s|' "$STAYBLE_DATA_DIR" "$@" >>'${log}'
echo >>'${log}'
test "$2" != "$FAIL"`
    );
    await write(
      "bin/node",
      `#!/bin/sh
printf 'record|%s|' "$TZ" "$(cat)" >>'${log}'
echo >>'${log}'`
    );
    await write(
      "recorder/stayble-record.sh",
      await readFile(join(import.meta.dir, "stayble-record.sh"), "utf8")
    );
    const run = async (FAIL: string) => {
      await writeFile(log, "");
      const { exitCode } = Bun.spawnSync(
        ["sh", join(dir, "recorder/stayble-record.sh")],
        {
          cwd: join(dir, "work"),
          env: {
            ...process.env,
            PATH: join(dir, "bin") + ":" + process.env.PATH,
            FAIL,
          },
          stdin: Buffer.from("steps"),
          stdout: "ignore",
          stderr: "ignore",
        }
      );
      return { exitCode, calls: (await readFile(log, "utf8")).split("\n") };
    };
    const data = "/tmp/stayble|";
    const seeded = [
      data + "tenant|create|kowhai|Kōwhai Kennels & Cattery|*|",
      data + "tenant|seed-data|kowhai|",
    ];
    const good = await run("");
    expect(good.exitCode).toBe(0);
    expect(good.calls.slice(0, 2)).toEqual(seeded);
    // The server starts in the background, so it may log on either side.
    expect(good.calls.slice(2).sort()).toEqual([
      "",
      data + "serve|--test-sign-in|",
      "record|Pacific/Auckland|record|steps|",
    ]);
    const bad = await run("seed-data");
    expect(bad.exitCode).not.toBe(0);
    expect(bad.calls).toEqual([...seeded, ""]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
