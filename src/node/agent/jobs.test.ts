import { test, expect } from "bun:test";
import { Hono } from "hono";
import { ProviderPaused } from "./t3";
import { Database } from "bun:sqlite";
import { agentRoutes, createWorker } from "./jobs";
const config = {
  repo: "owner/project",
  author: "owner",
  origin: "https://pull.example.org",
  key: "fixture",
  token: "fixture",
  prefix: "feature/",
};
const headers = {
  "X-Pulldash-Key": config.key,
  Origin: config.origin,
  "Content-Type": "application/json",
};
const initial = "a".repeat(40),
  fix = "b".repeat(40),
  next = "c".repeat(40);
const group = {
  repo: config.repo,
  pr: 1,
  head: initial,
  baseline: initial,
  replies: [
    { root: 1, reply: 2 },
    { root: 3, reply: 4 },
  ],
};
const fixRun = {
  provider: "Codex" as const,
  threadId: "builder",
  runId: "fix",
};
const reviewRun = {
  provider: "Claude" as const,
  threadId: "reviewer",
  runId: "check",
};
const query = "?repo=owner/project&pr=1";
function fixture() {
  const db = new Database(":memory:");
  const state = {
    head: initial,
    tip: fix,
    login: "owner",
    lost: false,
    branch: "feature/test",
    stale: false,
    paused: "",
    pushes: 0,
    oldHeadReads: 0,
    fallback: false,
    reuseThread: false,
    loseReview: false,
  };
  const prepared: string[] = [];
  const reviewed: string[] = [];
  const posted: {
    id: number;
    body: string;
    in_reply_to_id: number;
    user: { login: string };
  }[] = [];
  const runner = {
    async prepare(
      _repo: string,
      _branch: string,
      head: string,
      baseline: string,
      context: string
    ) {
      prepared.push(context);
      if (state.paused === "Codex") throw new ProviderPaused("Codex");
      if (state.stale) state.head = next;
      return {
        run: state.fallback ? { ...fixRun, provider: "agy" as const } : fixRun,
        summary: "summary",
        tip: state.tip,
        patch: baseline === state.tip ? "" : baseline + ".." + state.tip,
        async push() {
          state.pushes++;
          expect(state.head).toBe(head);
          state.head = state.tip;
        },
      };
    },
    async review(context: string, patch: string) {
      expect(JSON.parse(context)[0]).toEqual({
        path: "a",
        finding: "finding",
        requests: ["please fix"],
      });
      reviewed.push(patch);
      if (state.paused === "Claude") throw new ProviderPaused("Claude");
      if (state.paused === "agy") throw new ProviderPaused("agy");
      return {
        text: "No findings.",
        run: state.fallback
          ? {
              ...reviewRun,
              provider: "agy" as const,
              threadId: state.reuseThread
                ? fixRun.threadId
                : reviewRun.threadId,
            }
          : reviewRun,
      };
    },
  };
  async function send(url: string, init: RequestInit) {
    const path = new URL(url).pathname;
    const commits = [initial, fix, next].slice(
      0,
      [initial, fix, next].indexOf(state.head) + 1
    );
    if (path.endsWith("/1")) {
      const lagging = state.pushes > 0 && state.oldHeadReads > 0;
      if (lagging) state.oldHeadReads--;
      return Response.json({
        state: "open",
        user: { login: config.author },
        head: {
          sha: lagging ? initial : state.head,
          ref: state.branch,
          repo: { full_name: config.repo, default_branch: "main" },
        },
        base: { ref: "main" },
        commits: commits.length,
      });
    }
    if (path.endsWith("/commits"))
      return Response.json(commits.map((sha) => ({ sha })));
    if (path.endsWith("/comments"))
      return Response.json([
        ...[1, 3].map((id) => ({
          id,
          original_commit_id: initial,
          path: "a",
          body: "finding",
          diff_hunk: "context",
        })),
        ...[2, 4, 6, 8].map((id) => ({
          id,
          user: { login: state.login },
          body: "please fix",
          in_reply_to_id: id === 4 ? 3 : 1,
        })),
        ...posted,
      ]);
    if (init.method === "POST" && path.endsWith("/replies")) {
      const reply = {
        id: 100 + posted.length,
        in_reply_to_id: Number(path.split("/").at(-2)),
        body: JSON.parse(String(init.body)).body,
        user: { login: config.author },
      };
      posted.push(reply);
      if (state.lost || (state.loseReview && posted.length === 3)) {
        state.lost = false;
        throw Error("connection lost");
      }
      return Response.json(reply);
    }
    throw Error(path);
  }
  const start = () => createWorker(config, db, runner, send, async () => {});
  const worker = start();
  const app = new Hono().route("/api/agent", worker.app);
  const submit = (data: typeof group & { pauseId?: string } = group) =>
    app.request("/api/agent/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify(data),
    });
  const status = async (summary = false) =>
    (
      await (
        await app.request(
          "/api/agent/status" + query + (summary ? "&summary=1" : ""),
          {
            headers: {
              "X-Pulldash-Key": config.key,
              Referer: config.origin + "/project/1",
            },
          }
        )
      ).json()
    ).jobs[0];
  return {
    worker,
    db,
    start,
    submit,
    status,
    state,
    posted,
    prepared,
    reviewed,
  };
}
test("only authenticated same-origin submissions with verified threads and head run", async () => {
  const { worker, submit, state, prepared } = fixture();
  expect(
    (await agentRoutes({}).request("/jobs", { method: "POST" })).status
  ).toBe(404);
  for (const change of [
    { Origin: "https://other.invalid" },
    { "X-Pulldash-Key": "wrong" },
  ])
    expect(
      (
        await worker.app.request("/jobs", {
          method: "POST",
          headers: { ...headers, ...change },
          body: JSON.stringify(group),
        })
      ).status
    ).toBe(403);
  expect(await (await worker.app.request("/enabled")).json()).toEqual({
    enabled: false,
  });
  expect(await (await worker.app.request("/enabled" + query)).json()).toEqual({
    enabled: true,
  });
  const stale = await submit({ ...group, head: fix });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toContain("Head or baseline changed");
  expect(
    (await submit({ ...group, replies: [{ root: 1, reply: 4 }] })).status
  ).toBe(409);
  state.branch = "main";
  expect((await submit()).status).toBe(409);
  state.branch = "feature/test";
  state.login = "spoof";
  expect((await submit()).status).toBe(409);
  expect(prepared).toEqual([]);
});
test("group and replay run once, then review only new changes, skipping a no-op", async () => {
  const { worker, submit, status, state, posted, prepared, reviewed } =
    fixture();
  const preflight = async () =>
    await (
      await worker.app.request("/preflight" + query + "&roots=1,3", { headers })
    ).json();
  expect(await preflight()).toMatchObject({
    baseline: null,
    suggested: initial,
  });
  expect((await submit()).status).toBe(202);
  await worker.settle();
  expect((await submit()).status).toBe(200);
  expect(prepared.length).toBe(1);
  expect(JSON.parse(prepared[0])).toHaveLength(2);
  expect(posted[0].body).toContain("/commit/" + fix);
  expect((await status()).comments).toEqual(
    ["Codex", "Codex", "Claude", "Claude"].map((provider, i) => ({
      provider,
      role: i < 2 ? "fix" : "review",
      id: i + 100,
    }))
  );
  expect((await preflight()).baseline).toBe(fix);
  const second = { ...group, head: fix, replies: [{ root: 1, reply: 6 }] };
  expect((await submit(second)).status).toBe(409);
  state.tip = next;
  expect((await submit({ ...second, baseline: fix })).status).toBe(202);
  await worker.settle();
  const { patch, ...summary } = await status();
  expect(patch).toBe(fix + ".." + next);
  expect(await status(true)).toEqual(summary);
  expect((await status()).patch).toBe(patch);
  expect(
    (
      await submit({
        ...group,
        head: next,
        baseline: next,
        replies: [{ root: 1, reply: 8 }],
      })
    ).status
  ).toBe(202);
  await worker.settle();
  expect(reviewed).toEqual([initial + ".." + fix, fix + ".." + next]);
  expect((await status()).comments).toEqual([
    { id: 106, provider: "Codex", role: "fix" },
  ]);
});
test("lost publication is reconciled after restart without another fix or duplicate", async () => {
  const { worker, submit, status, state, posted, prepared, start, db } =
    fixture();
  state.lost = true;
  await submit();
  await worker.settle();
  expect((await status()).status).toBe("failed");
  db.run(
    "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
  );
  await start().settle();
  expect((await status()).status).toBe("done");
  expect(posted).toHaveLength(4);
  expect(prepared).toHaveLength(1);
});
test("moved branch stops before push", async () => {
  const { worker, submit, status, state, posted } = fixture();
  state.stale = true;
  await submit();
  await worker.settle();
  expect((await status()).error).toContain("PR moved");
  expect(posted).toHaveLength(0);
});
test("resuming a failed publication requires the same authorized group", async () => {
  const { worker, submit, status, state, posted, prepared } = fixture();
  state.lost = true;
  await submit();
  await worker.settle();
  expect((await status()).retryable).toBe(true);
  expect(
    (
      await worker.app.request("/jobs", {
        method: "POST",
        headers: { ...headers, "X-Pulldash-Key": "wrong" },
        body: JSON.stringify(group),
      })
    ).status
  ).toBe(403);
  expect(
    (await submit({ ...group, replies: group.replies.slice(0, 1) })).status
  ).toBe(409);
  expect((await status()).status).toBe("failed");
  await submit();
  await worker.settle();
  expect((await status()).status).toBe("done");
  expect(posted).toHaveLength(4);
  expect(prepared).toHaveLength(1);
});

test("a pause needs explicit consent for each retry and resumes only the unfinished provider", async () => {
  const { state, worker, submit, status, prepared, posted, reviewed, start } =
    fixture();
  state.paused = "Codex";
  await submit();
  await worker.settle();
  const first = await status();
  expect(first.status).toBe("paused");
  expect(first.error).toContain("Codex");
  expect(posted).toHaveLength(0);
  await start().settle();
  await submit();
  await worker.settle();
  expect(prepared).toHaveLength(1);

  state.paused = "Claude";
  await submit({ ...group, pauseId: first.pauseId });
  await worker.settle();
  const second = await status();
  expect(second).toMatchObject({ status: "paused", fixRun, tip: fix });
  expect(second.error).toContain("Claude");
  expect(second.reviewRun).toBeUndefined();
  expect(posted).toHaveLength(2);
  expect((await submit({ ...group, pauseId: first.pauseId })).status).toBe(409);

  state.paused = "";
  await submit({ ...group, pauseId: second.pauseId });
  await worker.settle();
  expect(await status()).toMatchObject({ status: "done", fixRun, reviewRun });
  expect(prepared).toHaveLength(2);
  expect(state.pushes).toBe(1);
  expect(reviewed).toEqual([initial + ".." + fix, initial + ".." + fix]);
  expect(posted).toHaveLength(4);
});

test("a moved PR cannot restart paused Codex", async () => {
  const { state, worker, submit, status, prepared } = fixture();
  state.paused = "Codex";
  await submit();
  await worker.settle();
  state.head = next;
  await submit({ ...group, pauseId: (await status()).pauseId });
  await worker.settle();
  expect((await status()).error).toContain("PR moved");
  expect(prepared).toHaveLength(1);
});

test("agy can fix and review in separate threads without duplicating a lost review reply", async () => {
  const { state, worker, submit, status, posted, prepared, reviewed } =
    fixture();
  state.fallback = true;
  state.loseReview = true;
  state.paused = "agy";
  await submit();
  await worker.settle();
  const paused = await status();
  expect(paused.stage).toBe("agy review");
  expect(paused.status).toBe("paused");
  state.paused = "";
  await submit({ ...group, pauseId: paused.pauseId });
  await worker.settle();
  expect((await status()).status).toBe("failed");
  await submit();
  await worker.settle();
  const done = await status();
  expect(done.status).toBe("done");
  expect(done.fixRun.threadId).not.toBe(done.reviewRun.threadId);
  expect(done.comments).toEqual(
    ["fix", "fix", "review", "review"].map((role, i) => ({
      id: 100 + i,
      role,
      provider: "agy",
    }))
  );
  expect(posted).toHaveLength(4);
  expect(posted[0].body).toContain("1 fix agy -->");
  expect(posted[2].body).toContain("1 review agy -->");
  expect(prepared).toHaveLength(1);
  expect(reviewed).toHaveLength(2);
  expect(state.pushes).toBe(1);
});

test("a reviewer cannot reuse the fix thread", async () => {
  const { state, worker, submit, status, posted } = fixture();
  state.fallback = true;
  state.reuseThread = true;
  await submit();
  await worker.settle();
  expect((await status()).error).toBe("Unverified review.");
  expect(posted).toHaveLength(2);
});

test("a pre-T3 publication without a run record cannot replay an uncertain push", async () => {
  const { worker, submit, status, state, posted, start, db } = fixture();
  state.lost = true;
  await submit();
  await worker.settle();
  db.run(
    "UPDATE jobs SET state='running',data=json_remove(json_set(data,'$.job.status','running'),'$.job.fixRun')"
  );
  await start().settle();
  expect(await status()).toMatchObject({ status: "failed", retryable: false });
  expect((await status()).error).toContain("No T3 record");
  await submit();
  await worker.settle();
  expect(state.pushes).toBe(1);
  expect(posted).toHaveLength(1);
});

test("a lagging PR head after a successful push does not repeat the fix", async () => {
  for (const reads of [2, 100]) {
    const { state, worker, submit, status, prepared, posted } = fixture();
    state.oldHeadReads = reads;
    await submit();
    await worker.settle();
    expect((await status()).status).toBe(reads === 2 ? "done" : "failed");
    expect(state.pushes).toBe(1);
    expect(prepared).toHaveLength(1);
    expect(posted).toHaveLength(reads === 2 ? 4 : 0);
  }
});
