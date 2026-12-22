import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { createWorker } from "../agent/jobs";
import { pullRoutes } from "./routes";

const repo = "org/repo",
  head = "a".repeat(40);
function fixture() {
  const config = {
    author: "me",
    targets: [
      { repo, prefix: "feature/" },
      { repo: "org/other", prefix: "feature/" },
    ],
    verify: async () => false,
    token: "worker",
    origin: "https://example.org",
  };
  const db = new Database(":memory:");
  const fail = async (): Promise<never> => {
    throw Error("secret");
  };
  const worker = createWorker(
    config,
    db,
    { prepare: fail, review: fail },
    fail
  );
  const calls: string[] = [];
  const grants = [["read"], ["read", "comment", "review"]];
  const credentials = grants.map((grants, i) => ({
    digest: createHash("sha256").update(String(i).repeat(32)).digest("hex"),
    repos: [repo],
    grants,
  }));
  const api: Parameters<typeof pullRoutes>[4] = async (
    _,
    __,
    operation,
    input,
    token
  ) => {
    calls.push(operation + "-" + token);
    if (input.body === "lost" || operation === "list") throw Error("secret");
    if (operation === "comments") return { comments: [{ id: 8 }] };
    return { id: 9 };
  };
  const start = () =>
    pullRoutes(worker.service, credentials, "reader", "writer", api);
  const app = start();
  const path = "/repos/org/repo/pulls/3/";
  function send(
    action: string,
    actor = 0,
    data?: Record<string, unknown>,
    server = app
  ) {
    return server.request(action.startsWith("/") ? action : path + action, {
      method: data ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + String(actor).repeat(32),
        "Content-Type": "application/json",
        "Idempotency-Key": "example-12345678",
      },
      body: data ? JSON.stringify({ head, ...data }) : undefined,
    });
  }
  return { db, send, start, calls };
}
test("authorization precedes upstream requests, mutations and replay", async () => {
  const { send, calls } = fixture();
  expect((await send("show", 2)).status).toBe(401);
  expect((await send("/repos/org/other/pulls/3/show")).status).toBe(403);
  for (const action of [
    "comment",
    "reply",
    "resolve",
    "reopen",
    "review-submit",
    "review-request",
    "review-run",
    "queue-add",
    "queue-remove",
    "fix",
    "jobs-resume",
    "jobs-retry",
  ])
    expect((await send(action, 0, {})).status).toBe(403);
  expect((await send("review-run", 1, { publish: true })).status).toBe(403);
  expect((await send("fix-preview")).status).toBe(403);
  expect(calls).toEqual([]);
  expect(await (await send("comments")).json()).toEqual({
    comments: [{ id: 8, queue: "unknown", submission: null }],
  });
  expect(await (await send("/pulls")).json()).toEqual({
    pulls: [],
    partial: true,
    errors: [repo],
  });
});
test("a comment sent again reports its newest job", async () => {
  const { db, send } = fixture();
  for (const id of ["released", "current"])
    db.run("INSERT INTO jobs VALUES(?,?,3,'failed',?)", [
      id,
      repo,
      JSON.stringify({ job: { id, replies: [{ root: 1, reply: 8 }] } }),
    ]);
  const { comments } = await (await send("comments")).json();
  expect(comments[0].submission.id).toBe("current");
});
test("request reservation survives response loss and restart, never resends or leaks credentials", async () => {
  for (const body of ["ok", "lost"]) {
    const { send, start, calls } = fixture();
    const first = await send("comment", 1, { body });
    const repeated = await send("comment", 1, { body }, start());
    expect(first.status).toBe(body === "ok" ? 200 : 409);
    expect(repeated.status).toBe(first.status);
    expect(await first.text()).not.toContain("secret");
    expect((await send("comment", 1, { body: "changed" })).status).toBe(409);
    expect(calls).toEqual(["comment-writer"]);
  }
});
