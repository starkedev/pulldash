import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { WorkerService } from "../agent/jobs";
import { github } from "./github";
import { reviews } from "./reviews";

const permissions = new Map(
  Object.entries({
    comment: "comment",
    reply: "comment",
    "review-submit": "comment",
    "review-request": "request",
    resolve: "resolve",
    reopen: "resolve",
    "queue-add": "queue",
    "queue-remove": "queue",
    "review-run": "review",
    fix: "fix",
    "jobs-retry": "fix",
    "jobs-resume": "fix",
  })
);
const reads = new Set([
  "show",
  "files",
  "checks",
  "comments",
  "diff",
  "jobs",
  "queue-list",
  "review-show",
  "fix-preview",
]);
type Credential = { digest: string; repos: string[]; grants: string[] };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function configuredRoutes(service: WorkerService, env = process.env) {
  const file = env.PULLDASH_CLI_CONFIG;
  if (!file) return new Hono<{ Variables: { token: Credential } }>();
  const { reader, writer, credentials } = JSON.parse(
    readFileSync(file, "utf8")
  );
  return pullRoutes(service, credentials, reader, writer);
}
export function pullRoutes(
  service: WorkerService,
  credentials: Credential[],
  reader: string,
  writer: string | undefined,
  api = github,
  reviewer = reviews(service.db, reader)
) {
  const { db, author } = service;
  const tokens = new Map<string, Credential>();
  if (
    !Array.isArray(credentials) ||
    typeof reader !== "string" ||
    !reader ||
    (writer !== undefined &&
      (typeof writer !== "string" || !writer || writer === reader))
  )
    throw Error("Invalid Pull configuration");
  for (const token of credentials) {
    if (
      !/^[a-f0-9]{64}$/.test(token.digest) ||
      tokens.has(token.digest) ||
      !Array.isArray(token.repos) ||
      !token.repos.every((repo) => service.repos.includes(repo)) ||
      !Array.isArray(token.grants) ||
      !token.grants.includes("read")
    )
      throw Error("Invalid Pull grants");
    tokens.set(token.digest, token);
  }
  db.run(
    "CREATE TABLE IF NOT EXISTS pull_requests(principal TEXT, request TEXT, fingerprint TEXT, result TEXT, PRIMARY KEY(principal,request))"
  );
  const app = new Hono<{ Variables: { token: Credential } }>();
  app.onError((_err, c) =>
    c.json(
      {
        error: "Pull data unavailable. Check permissions and upstream status.",
      },
      502
    )
  );
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const bearer = /^Bearer ([\w-]{32,256})$/.exec(
      c.req.header("Authorization") ?? ""
    );
    const token = bearer && tokens.get(hash(bearer[1]));
    if (!token) return c.json({ error: "Pull credential required." }, 401);
    c.set("token", token);
    await next();
  });
  app.get("/pulls", async (c) => {
    const pulls = [],
      errors: string[] = [];
    for (const repo of new Set(c.get("token").repos)) {
      try {
        const result = await api(
          repo,
          0,
          "list",
          { mine: c.req.query("mine") === "1", author },
          reader
        );
        for (const p of result.pulls) pulls.push({ ...p, repo });
      } catch {
        errors.push(repo);
      }
    }
    return c.json({ pulls, errors, partial: errors.length > 0 });
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 262144,
      onError: (c) => c.json({ error: "Request too large." }, 413),
    })
  );
  app.all("/repos/:owner/:repo/pulls/:pr/:action", async (c) => {
    const p = c.req.param(),
      repo = p.owner + "/" + p.repo,
      pr = Number(p.pr),
      action = p.action;
    const { digest, grants, repos } = c.get("token");
    if (!repos.includes(repo) || !Number.isSafeInteger(pr) || pr < 1)
      return c.json({ error: "Invalid target." }, 403);
    if (c.req.method === "GET" && reads.has(action)) {
      if (action === "jobs") return c.json({ jobs: service.jobs(repo, pr) });
      if (action === "queue-list") return c.json(service.selection(repo, pr));
      if (action === "fix-preview") {
        if (!grants.includes("fix"))
          return c.json({ error: "Fix permission required." }, 403);
        return c.json(
          await service.preview(repo, pr, digest, c.req.query("baseline"))
        );
      }
      if (action === "review-show") {
        if (!grants.includes("review"))
          return c.json({ error: "Review permission required." }, 403);
        return c.json(reviewer.show(repo, pr, digest, c.req.query("id") ?? ""));
      }
      const result = await api(
        repo,
        pr,
        action,
        { unresolved: c.req.query("unresolved") === "1" },
        reader
      );
      if (action === "comments") {
        const states = service.states(repo, pr),
          jobs = service.jobs(repo, pr);
        // Newest first, and a released comment can be in more than one job.
        const claimed = new Map(
          jobs
            .reverse()
            .flatMap((j) => j.replies.map((r) => [r.reply, j] as const))
        );
        for (const item of result.comments) {
          const job = claimed.get(item.id);
          item.queue = states.get(item.id) ?? "unknown";
          item.submission = job
            ? {
                id: job.id,
                status: job.status,
                stage: job.stage,
                startedAt: job.startedAt,
                confirmedPush: job.confirmedPush,
                fixProvider: job.fixProvider,
                reviewProvider: job.reviewProvider,
                outputs: job.comments,
              }
            : null;
        }
      }
      return c.json(result);
    }
    const permission = permissions.get(action);
    if (c.req.method !== "POST" || !permission || !grants.includes(permission))
      return c.json({ error: "Action denied." }, 403);
    const id = c.req.header("Idempotency-Key") ?? "";
    if (
      !/^[\w-]{16,128}$/.test(id) ||
      c.req.header("Content-Type")?.split(";")[0] !== "application/json"
    )
      return c.json({ error: "Expected JSON and Idempotency-Key." }, 400);
    const input = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (
      !input ||
      typeof input.head !== "string" ||
      !/^[a-f0-9]{40}$/.test(input.head)
    )
      return c.json({ error: "Expected PR head." }, 400);
    if (action === "review-run" && input.publish && !grants.includes("publish"))
      return c.json({ error: "Publish permission required." }, 403);
    const discussion = ["comment", "request", "resolve"].includes(permission);
    if ((discussion || input.publish) && !writer)
      return c.json({ error: "Discussion writes disabled." }, 403);
    const fingerprint = hash(JSON.stringify([repo, pr, action, input]));
    const reserved = db.run(
      "INSERT OR IGNORE INTO pull_requests VALUES(?,?,?,NULL)",
      [digest, id, fingerprint]
    );
    if (!reserved.changes) {
      const previous = db
        .query<
          { fingerprint: string; result: string | null },
          [string, string]
        >("SELECT fingerprint,result FROM pull_requests WHERE principal=? AND request=?")
        .get(digest, id)!;
      if (previous.fingerprint !== fingerprint || !previous.result)
        return c.json(
          {
            error:
              "Request changed, in progress or outcome uncertain. Inspect before resending.",
          },
          409
        );
      return c.json(JSON.parse(previous.result));
    }
    const head = input.head;
    const verify = () => service.verify(repo, pr);
    const execute = async () => {
      if (discussion)
        return api(repo, pr, action, { ...input, author }, writer!);
      if (action === "review-run") {
        if ((await verify()) !== head) throw Error();
        return reviewer.start(
          repo,
          pr,
          digest,
          input,
          async (body) => {
            await api(
              repo,
              pr,
              "review-submit",
              { author, body, head, comments: [] },
              writer!
            );
          },
          verify
        );
      }
      if (permission === "queue" && typeof input.reply === "number")
        return service.change(
          repo,
          pr,
          input.reply,
          action === "queue-remove",
          head
        );
      if (action === "fix" && typeof input.preview === "string")
        return {
          id: await service.start(repo, pr, digest, head, input.preview),
        };
      if (typeof input.id === "string") {
        if (
          action === "jobs-resume" &&
          typeof input.pauseId === "string" &&
          input.pauseId
        )
          return {
            id: await service.restart(repo, pr, input.id, head, input.pauseId),
          };
        if (action === "jobs-retry")
          return { id: await service.restart(repo, pr, input.id, head) };
      }
      throw Error();
    };
    try {
      const result = await execute();
      db.run(
        "UPDATE pull_requests SET result=? WHERE principal=? AND request=?",
        [JSON.stringify(result), digest, id]
      );
      return c.json(result);
    } catch {
      return c.json(
        {
          error:
            "Request not confirmed. Check target, head, queue and upstream outcome before retrying.",
        },
        409
      );
    }
  });
  app.all("*", (c) => c.json({ error: "Unknown Pull operation." }, 404));
  return app;
}
