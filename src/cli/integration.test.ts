import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { main } from "./pull";
import { createWorker } from "../node/agent/jobs";
import { pullRoutes } from "../node/pull/routes";
import { github } from "../node/pull/github";

test("CLI and browser share submitted replies through one authenticated worker", async () => {
  const db = new Database(":memory:");
  const token = "v".repeat(40);
  const config = {
    repo: "owner/app",
    author: "owner",
    prefix: "feature/",
    origin: "https://pull.example.org",
    verify: async (jwt: string) => jwt === "browser",
    token: "worker",
  };
  const initial = "a".repeat(40),
    tip = "b".repeat(40);
  const user = { login: config.author };
  let head = initial;
  const posted: string[] = [];
  const general: unknown[] = [];
  async function upstream(url: string, init: RequestInit) {
    const path = new URL(url).pathname;
    if (path === "/user") return Response.json(user);
    if (path.endsWith("/pulls/1"))
      return Response.json({
        number: 1,
        state: "open",
        user,
        commits: 1,
        head: {
          sha: head,
          ref: "feature/test",
          repo: {
            full_name: config.repo,
            default_branch: "main",
            archived: false,
          },
        },
        base: { ref: "main", sha: initial },
      });
    if (path.endsWith("/commits")) return Response.json([{ sha: initial }]);
    if (path.endsWith("/reviews")) return Response.json([]);
    if (path.endsWith("/issues/1/comments") && init.method !== "POST")
      return Response.json(general);
    if (path.endsWith("/comments") && init.method !== "POST")
      return Response.json([
        {
          id: 1,
          user,
          original_commit_id: initial,
          path: "a",
          body: "finding",
          diff_hunk: "context",
        },
        { id: 2, user, body: "please fix", in_reply_to_id: 1 },
      ]);
    if (
      init.method === "POST" &&
      (path.endsWith("/replies") || path.endsWith("/issues/1/comments"))
    ) {
      const body = JSON.parse(String(init.body)).body;
      posted.push(body);
      const comment = { id: 100 + posted.length, user, body };
      if (path.endsWith("/replies"))
        return Response.json({ ...comment, in_reply_to_id: 1 });
      general.push(comment);
      return Response.json(comment);
    }
    throw Error("Unexpected upstream request");
  }
  const worker = createWorker(
    config,
    db,
    {
      async prepare() {
        return {
          run: { provider: "Codex", threadId: "b", runId: "fix" },
          tip,
          baseline: initial,
          patch: "+fixed",
          summary: "Fixed",
          async push() {
            head = tip;
          },
        };
      },
      async review() {
        return {
          text: "No findings",
          run: { provider: "Claude", threadId: "c", runId: "review" },
        };
      },
    },
    upstream
  );
  const api = pullRoutes(
    worker.service,
    [
      {
        digest: createHash("sha256").update(token).digest("hex"),
        repos: [config.repo],
        grants: ["read", "comment", "queue", "fix"],
      },
    ],
    "reader",
    "writer",
    (repo, pr, action, input, credential) =>
      github(repo, pr, action, input, credential, upstream)
  );
  const app = new Hono().route("/api/v1", api).route("/api/agent", worker.app);
  async function cli(args: string) {
    const errors: string[] = [];
    let output = "";
    const code = await main([...args.split(" "), "--json"], {
      env: {
        PULL_ORIGIN: config.origin,
        PULL_TOKEN: token,
        PULL_OWNER: "owner",
      },
      stdin: () => null,
      send: async (r) => app.fetch(r),
      out: (s) => (output = s),
      err: (s) => errors.push(s),
    });
    expect(code, errors.join("\n")).toBe(0);
    return JSON.parse(output);
  }
  const write = "comment app 1 --body Thanks --request-id integration-test";
  await cli(write);
  await cli(write);
  expect(posted).toEqual(["**Pull agent**\n\nThanks"]);
  await cli("queue add app 1 --reply 2");
  const browser = async (path: string) => {
    const response = await app.request(
      "/api/agent/" + path + "?repo=owner/app&pr=1",
      {
        headers: {
          Origin: config.origin,
          "Cf-Access-Jwt-Assertion": "browser",
        },
      }
    );
    return response.json();
  };
  // The browser can still send the queued reply, but not the agent's comment.
  expect((await browser("inbox")).ids).toEqual([1, 2]);
  const preview = await cli("fix app 1 --dry-run");
  expect(preview.head).toBe(initial);
  expect(head).toBe(initial);
  const result = await cli("fix app 1 --preview " + preview.preview);
  await worker.settle();
  const { jobs } = await cli("jobs app 1");
  expect(jobs[0]).toMatchObject({
    id: result.id,
    status: "done",
    confirmedPush: tip,
  });
  expect((await cli("queue list app 1")).replies).toEqual([]);
  expect((await browser("inbox")).ids).toEqual([1]);
  expect((await browser("status")).jobs[0].id).toBe(result.id);
  expect(posted.length).toBe(3);
  db.close();
});
