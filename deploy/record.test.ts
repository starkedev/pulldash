import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
        newContext: async () => ({
          setDefaultTimeout(){},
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
          RECORD_ORIGIN: "http://127.0.0.1:4173",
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
      ["open", "http://127.0.0.1:4173/settings"],
      ["waitFor", "#ready", "visible"],
      ["start"],
      ["fill", "input", "Demo"],
      ["click", "button"],
      ["waitFor", "#result", "visible"],
    ]);
    const outside = run("//example.invalid/");
    expect(outside.exitCode).not.toBe(0);
    expect(outside.stdout.length).toBe(0);
    expect(outside.stderr.toString()).toContain("Expected a local app path");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
