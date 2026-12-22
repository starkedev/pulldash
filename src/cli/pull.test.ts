import { expect, test } from "bun:test";
import { main } from "./pull";
import { Hono } from "hono";

const head = "a".repeat(40);
const token = "x".repeat(32);
const origin = "https://api.example.org";
const path = "/api/v1/repos/starkedev/.loom/pulls/3/";
const key = "sample-request-001";
const group = [{ file: "a.ts", line: 1, body: "Check this." }];

async function run(
  command: string,
  input = "",
  respond?: (req: Request) => Response,
  env?: Record<string, string | undefined>
) {
  const calls: { path: string; key: string | undefined; body: unknown }[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const app = new Hono();
  app.all("*", async (c) => {
    const req = c.req.raw;
    const url = new URL(req.url);
    expect(url.origin).toBe(origin);
    expect(req.redirect).toBe("error");
    expect(req.headers.get("Authorization")).toBe("Bearer " + token);
    calls.push({
      path: url.pathname + url.search,
      key: c.req.header("Idempotency-Key"),
      body: req.method === "POST" ? await req.json() : null,
    });
    if (respond) return respond(req);
    return c.json({
      head,
      jobs: [{ id: "j", status: "paused", pauseId: "p" }],
    });
  });
  const code = await main(command.split(" "), {
    env: {
      PULL_TOKEN: token,
      PULL_ORIGIN: origin,
      PULL_PUBLIC_ORIGIN: "https://pull.example.org",
      ...env,
    },
    stdin: () => new Response(input).body,
    send: async (req) => app.fetch(req),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { calls, code, out, err };
}

test("CLI reads Pull URL targets through configured host, including watch and review retrieval", async () => {
  for (const [command, suffix] of [
    ["show https://pull.example.org/.loom/3", "show"],
    ["show https://pull.example.org/starkedev/.loom/3", "show"],
    ["show https://pull.example.org/starkedev/.loom/pull/3", "show"],
    ["show " + origin + "/starkedev/.loom/pull/3/", "show"],
    ["comments starkedev/.loom 3 --unresolved", "comments?unresolved=1"],
    ["files .loom 3", "files"],
    ["checks .loom 3", "checks"],
    ["diff .loom 3", "diff"],
    ["queue list .loom 3", "queue-list"],
    ["jobs watch .loom 3", "jobs"],
    ["review show .loom 3 abc", "review-show?id=abc"],
    [
      "fix .loom 3 --dry-run --baseline " + head,
      "fix-preview?baseline=" + head,
    ],
  ]) {
    const result = await run(command + " --json");
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([
      { path: path + suffix, key: undefined, body: null },
    ]);
    expect(JSON.parse(result.out[0]).head).toBe(head);
  }
  const list = await run("list --mine", "", () =>
    Response.json({ errors: ["Unavailable"] })
  );
  expect(list.calls[0].path).toBe("/api/v1/pulls?mine=1");
  expect(list.code).toBe(1);
  expect(list.out[0]).toContain("Unavailable");
});

test("writes pin the head, use a stable replay key, and include only command-specific fields", async () => {
  const cases: [string, string, object, string?][] = [
    ["comment .loom 3 --body Hello", "comment", { body: "Hello" }],
    [
      "comment .loom 3 --file a.ts --line 1 --head " + head,
      "comment",
      group[0],
      group[0].body,
    ],
    ["reply .loom 3 15", "reply", { id: 15, body: "Hello" }, "Hello"],
    ["resolve .loom 3 15", "resolve", { id: 15 }],
    ["reopen .loom 3 15", "reopen", { id: 15 }],
    [
      "review submit .loom 3 --head " + head,
      "review-submit",
      { comments: group },
      JSON.stringify(group),
    ],
    [
      "review request .loom 3 --reviewer sam",
      "review-request",
      { reviewer: "sam" },
    ],
    [
      "review run .loom 3 --incremental --publish",
      "review-run",
      { incremental: true, publish: true },
    ],
    ["queue add .loom 3 --reply 7", "queue-add", { reply: 7 }],
    ["queue remove .loom 3 --reply 7", "queue-remove", { reply: 7 }],
    ["fix .loom 3 --preview token", "fix", { preview: "token" }],
    ["jobs resume .loom 3 j", "jobs-resume", { id: "j", pauseId: "p" }],
    ["jobs retry .loom 3 j", "jobs-retry", { id: "j" }],
  ];
  for (const [command, suffix, body, input] of cases) {
    const result = await run(command + " --request-id " + key, input);
    expect(result.code).toBe(0);
    if (command.includes("--head")) expect(result.calls).toHaveLength(1);
    else expect(result.calls[0].path).toBe(path + "show");
    expect(result.calls.at(-1)).toEqual({
      path: path + suffix,
      key,
      body: { head, ...body },
    });
    expect(result.err[0]).toContain("--request-id " + key + " --head " + head);
  }
  const replay = await run(
    "jobs resume .loom 3 j --request-id " + key + " --pause-id p --head " + head
  );
  expect(replay.calls.length).toBe(1);
});

test("reject malformed arguments before any network access", async () => {
  for (const cmd of [
    "show https://example.org/.loom/3",
    "show https://evil@pull.example.org/.loom/3",
    "show https://pull.example.org/starkedev/.loom/pulls/3",
    "show https://pull.example.org/starkedev/.loom/pull/3/files",
    "show https://pull.example.org/starkedev/.loom/pull",
    "show https://pull.example.org/pull/starkedev/.loom/3",
    "show ../x 3",
    "show .loom 0",
    "list --mine --mine",
    "resolve .loom 3",
    "review submit .loom 3 --head " + head,
    "review run .loom 3 --unknown",
    "fix .loom 3",
    "fix .loom 3 --preview bad --dry-run",
    "comment .loom 3 --line 1 --body bad --head " + head,
    "review run .loom 3 --head=",
    "review run .loom 3 --request-id=",
  ]) {
    const result = await run(cmd);
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(0);
  }
});

test("the server address must be configured and is never guessed", async () => {
  for (const [env, message] of [
    [{ PULL_ORIGIN: undefined }, "Set PULL_ORIGIN"],
    [{ PULL_ORIGIN: "" }, "Set PULL_ORIGIN"],
    [{ PULL_ORIGIN: "http://api.example.org" }, "PULL_ORIGIN must be"],
    [{ PULL_PUBLIC_ORIGIN: "pull.example.org" }, "PULL_PUBLIC_ORIGIN must be"],
    [{ PULL_PUBLIC_ORIGIN: undefined }, "Expected a Pull URL"],
  ] as const) {
    const command = "show https://pull.example.org/.loom/3";
    const result = await run(command, "", undefined, env);
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(0);
    expect(result.err[0]).toContain(message);
  }
});

test("inline comments never attach to a head the caller did not name", async () => {
  for (const [command, input] of [
    ["comment .loom 3 --file a.ts --line 1 --body Hello", ""],
    ["review submit .loom 3", JSON.stringify(group)],
  ]) {
    const result = await run(command, input);
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(0);
    expect(result.err[0]).toContain("--head");
  }
});

test("terminal output filters controls and errors avoid leaking credentials or HTML", async () => {
  const result = await run("show .loom 3", "", () =>
    Response.json({ title: "hello\x1b[31m\r" + token })
  );
  expect(result.out[0]).toBe("title: hello[31m[redacted]");
  const blocked = await run(
    "show .loom 3 --json",
    "",
    () => new Response("private page", { status: 403 })
  );
  expect(blocked.code).toBe(1);
  expect(blocked.err[0]).not.toContain("private page");
  expect(JSON.parse(blocked.err[0]).error).toContain("Expected JSON");
});
