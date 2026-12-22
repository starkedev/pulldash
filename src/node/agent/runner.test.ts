import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordApp, prepareChange, replaceOnce, runTests } from "./runner";

test("exact source edits reject ambiguous or stale text", () => {
  expect(replaceOnce("a$b", "$", "$&")).toBe("a$&b");
  expect(replaceOnce("", "", "created")).toBe("created");
  for (const pattern of ["", "aa", "missing"])
    expect(() => replaceOnce("aaa", pattern, "x")).toThrow();
});

test("untrusted refs and mutable images fail before execution", async () => {
  const adapters = {
    remote: "",
    propose: async () => {
      throw new Error("unexpected");
    },
    test: async () => {},
  };
  await expect(
    prepareChange(adapters, "--foo", "a".repeat(40), "b".repeat(40), "")
  ).rejects.toThrow("Invalid change target");
  await expect(runTests("/", "ubuntu:latest", "true")).rejects.toThrow(
    "pinned"
  );
});

test.if(!!process.env.PULLDASH_CANARY_IMAGE)(
  "Podman isolates tracked files, network, environment and hooks",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "runner-canary-"));
    const source = join(dir, "source");
    const image = process.env.PULLDASH_CANARY_IMAGE!;
    process.env.PULLDASH_CANARY_VALUE = "private";
    try {
      await mkdir(source);
      await writeFile(join(dir, "private"), "private");
      await writeFile(join(source, "tracked"), "ok");
      await writeFile(join(source, ".bashrc"), "touch /tmp/hook");
      await runTests(
        source,
        image,
        `test "$(cat tracked)" = ok
 test ! -e ${dir}/private
 test -z "$PULLDASH_CANARY_VALUE"
 test ! -e /tmp/hook
 test ! -e .git
 test "$(ls /sys/class/net)" = lo
 echo changed > tracked`
      );
      expect(await readFile(join(source, "tracked"), "utf8")).toBe("ok");
      // Exercise the bounded stdin/stdout channel with a WebM header fixture.
      const video = Buffer.alloc(80);
      video.writeUInt32BE(0x1a45dfa3);
      video.write("webm", 24);
      const steps = '[["open","/"]]';
      const profile = {
        image,
        command: "true",
        record: `test "$(cat)" = '${steps}' && printf '%s' '${video.toString("base64")}'`,
      };
      expect(await recordApp(source, profile, steps)).toEqual({ video });
      expect(
        await recordApp(source, { ...profile, record: "cat" }, steps)
      ).toMatchObject({ error: expect.stringContaining("WebM") });
      await expect(runTests(source, image, "exit 41")).rejects.toThrow(
        "podman run failed"
      );
    } finally {
      delete process.env.PULLDASH_CANARY_VALUE;
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000
);

test("isolated git fixture proves incremental ranges, rejected stale pushes, no-op and failed tests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runner-fixture-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const cleanups: (() => Promise<void>)[] = [];
  try {
    git("init", "--template=", "-b", "fix+one");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    await writeFile(join(dir, "file.txt"), "one\n");
    git("add", "file.txt");
    git("commit", "-m", "initial");
    git("switch", "-c", "other");
    const head = () => git("rev-parse", "fix+one").trim();
    const first = head();
    async function run(
      base: string,
      before: string,
      after: string,
      fail = false
    ) {
      const result = await prepareChange(
        {
          remote: dir,
          propose: async (input) => {
            const read = JSON.parse(input).contents["file.txt"];
            return {
              read: read ? [] : ["file.txt"],
              summary: "review fix",
              recording: after ? "" : '[["open","/"]]',
              run: { threadId: "fixture", runId: "turn", provider: "Codex" },
              edits: read && after ? [{ path: "file.txt", before, after }] : [],
            };
          },
          record: async (source, steps) => {
            expect(await readFile(join(source, "file.txt"), "utf8")).toBe(
              "two\n"
            );
            return recordApp(source, undefined, steps);
          },
          test: async (source) => {
            expect(await readFile(join(source, "file.txt"), "utf8")).toBe(
              after + "\n"
            );
            if (fail) throw new Error("Tests failed");
          },
        },
        "fix+one",
        head(),
        base,
        "thread"
      );
      cleanups.push(result.dispose);
      return result;
    }
    const a = await run(first, "one", "two");
    await a.push();
    expect(head()).toBe(a.tip);
    expect(a.patch).toBe(git("diff", first, a.tip));
    await expect(run(a.tip, "two", "broken", true)).rejects.toThrow(
      "Tests failed"
    );
    const noop = await run(a.tip, "", "");
    expect(noop.patch).toBe("");
    expect(noop.recording).toEqual({
      error:
        "Recording unavailable. No app recorder is configured for this repository.",
    });
    const b = await run(a.tip, "two", "three");
    const stale = await run(a.tip, "two", "four");
    await b.push();
    expect(b.patch).toBe(git("diff", a.tip, b.tip));
    expect(b.patch).not.toContain("-one");
    await expect(stale.push()).rejects.toThrow("git push failed");
    expect(head()).toBe(b.tip);

    // A rebase leaves the reviewed commit out of the fetch: use the head.
    const tree = git("rev-parse", first + "^{tree}").trim();
    const rebased = git("commit-tree", tree, "-m", "rebased").trim();
    git("update-ref", "refs/heads/fix+one", rebased);
    const c = await run(b.tip, "one", "five");
    await c.push();
    expect(c.baseline).toBe(rebased);
    expect(c.patch).toBe(git("diff", rebased, c.tip));
    expect((await run(rebased, "five", "six")).baseline).toBe(rebased);
    // Any other git failure still stops the run.
    await expect(run(tree, "five", "six")).rejects.toThrow("merge-base failed");
  } finally {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test.if(!!process.env.PULLDASH_STAYBLE_IMAGE)(
  "the offline Stayble image records sign-in validation and the signed-in demo business",
  async () => {
    const checkout = process.env.PULLDASH_STAYBLE_CHECKOUT;
    if (!checkout)
      throw Error("Set PULLDASH_STAYBLE_CHECKOUT to a prepared checkout");
    const source = await mkdtemp(join(tmpdir(), "stayble-record-"));
    try {
      execFileSync(
        "git",
        ["checkout-index", "--all", "--prefix=" + source + "/"],
        { cwd: checkout }
      );
      const checkIn = new Date(Date.now() - 3 * 86400000).toLocaleDateString(
        "en-NZ",
        {
          timeZone: "Pacific/Auckland",
          day: "numeric",
          month: "short",
          year: "numeric",
        }
      );
      const record = async (name: string, steps: string[][]) => {
        const result = await recordApp(
          source,
          {
            image: process.env.PULLDASH_STAYBLE_IMAGE!,
            command: "true",
            record: "sh /opt/recorder/stayble-record.sh",
          },
          JSON.stringify(steps)
        );
        if ("error" in result) throw Error(result.error);
        expect(result.video.byteLength).toBeGreaterThan(1024);
        // Keep the videos when asked, to look at what was recorded.
        const out = process.env.PULLDASH_STAYBLE_VIDEOS;
        if (out) await Bun.write(join(out, name + ".webm"), result.video);
      };
      await Promise.all([
        record("sign-in", [
          ["open", "http://login.localhost:4173/"],
          ["waitFor", "#email"],
          ["fill", "#email", "invalid"],
          ["click", "button[type=submit]"],
          ["waitFor", "#email-error"],
        ]),
        // Only the seeded business has this sample customer.
        record("signed-in", [
          ["open", "/customers"],
          ["waitFor", "text=Hemi Walker"],
          ["click", "text=Hemi Walker"],
          // Checked in three mornings ago. A browser in UTC shows the day before.
          ["waitFor", "text=" + checkIn],
          ["click", "text=Trial or meet-and-greet first"],
          ["waitFor", "text=Needs a trial or meet-and-greet"],
          // The change was saved, so it is still there on a fresh page.
          ["open", "/customers"],
          ["click", "text=Hemi Walker"],
          ["waitFor", "text=Needs a trial or meet-and-greet"],
        ]),
      ]);
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  },
  120000
);
