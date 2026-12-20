import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codex, review, prepareChange, replaceOnce, runTests } from "./runner";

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
    git("init", "--template=", "-b", "topic");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    await writeFile(join(dir, "file.txt"), "one\n");
    git("add", "file.txt");
    git("commit", "-m", "initial");
    git("switch", "-c", "other");
    const head = () => git("rev-parse", "topic").trim();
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
              edits: read && after ? [{ path: "file.txt", before, after }] : [],
            };
          },
          test: async (source) => {
            expect(await readFile(join(source, "file.txt"), "utf8")).toBe(
              after + "\n"
            );
            if (fail) throw new Error("Tests failed");
          },
        },
        "topic",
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
    const b = await run(a.tip, "two", "three");
    const stale = await run(a.tip, "two", "four");
    await b.push();
    expect(b.patch).toBe(git("diff", a.tip, b.tip));
    expect(b.patch).not.toContain("-one");
    await expect(stale.push()).rejects.toThrow("git push failed");
    expect(head()).toBe(b.tip);
  } finally {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

test("provider requests separate edit and review data and reject incomplete reviews", async () => {
  const proposal = { read: ["a.ts"], summary: "", edits: [] };
  const fix = await codex("queued request", {
    model: "codex-test",
    key: "test",
    async send(url, init) {
      expect(url).toBe("https://api.openai.com/v1/responses");
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body))).toMatchObject({
        input: "queued request",
        model: "codex-test",
        store: false,
        text: { format: { type: "json_schema", strict: true } },
      });
      return Response.json({
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: JSON.stringify(proposal) }],
          },
        ],
      });
    },
  });
  expect(fix).toEqual(proposal);
  const response = (stop_reason: string) => ({
    model: "claude-test",
    key: "test",
    async send(url: string, init: RequestInit) {
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      const body = JSON.parse(String(init.body));
      expect(body.tools).toBeUndefined();
      expect(body.messages).toEqual([
        { role: "user", content: "concern\n\nIncremental diff:\n+changed\n" },
      ]);
      return Response.json({
        stop_reason,
        content: [{ type: "text", text: "No new findings" }],
      });
    },
  });
  expect(await review("concern", "+changed\n", response("end_turn"))).toBe(
    "No new findings"
  );
  await expect(
    review("concern", "+changed\n", response("max_tokens"))
  ).rejects.toThrow("Incomplete");
  await expect(
    review("a".repeat(300000), "b".repeat(300000), response("end_turn"))
  ).rejects.toThrow("oversized");
});
