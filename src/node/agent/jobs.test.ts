import { test, expect } from "bun:test";
import { Hono } from "hono";
import { ProviderPaused } from "./t3";
import { Database } from "bun:sqlite";
import { agentRoutes, createWorker, parseRepositories } from "./jobs";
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
function fixture(targets?: ReturnType<typeof parseRepositories>) {
  const db = new Database(":memory:");
  const state = {
    head: initial,
    tip: fix,
    login: "owner",
    lost: false,
    branch: "feature/test",
    archived: false,
    defaultBranch: "main" as string | undefined,
    baseBranch: "main" as string | undefined,
    fork: false,
    author: config.author,
    stale: false,
    paused: "",
    pushes: 0,
    draft: false,
    failPush: false,
    losePush: false,
    onTop: "",
    history: [initial, fix, next],
    hidden: "",
    replies: [2, 4, 6, 8],
    onComments: undefined as (() => Promise<unknown>) | undefined,
    body: "please fix",
    oldHeadReads: 0,
    fallback: false,
    reuseThread: false,
    loseReview: false,
  };
  const prepared: string[] = [];
  const selected: unknown[] = [];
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
      context: string,
      profile?: unknown
    ) {
      selected.push([_repo, profile]);
      prepared.push(context);
      if (state.paused === "Codex") throw new ProviderPaused("Codex");
      if (state.stale) state.head = next;
      return {
        run: state.fallback ? { ...fixRun, provider: "agy" as const } : fixRun,
        summary: "summary",
        tip: state.tip,
        patch: baseline === state.tip ? "" : baseline + ".." + state.tip,
        async push() {
          if (state.failPush) throw Error("rejected");
          state.pushes++;
          expect(state.head).toBe(head);
          state.head = state.onTop || state.tip;
          if (state.losePush) throw Error("connection lost");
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
    const commits = state.history.slice(
      0,
      state.history.indexOf(state.head) + 1
    );
    if (path.endsWith("/1")) {
      const lagging = state.pushes > 0 && state.oldHeadReads > 0;
      if (lagging) state.oldHeadReads--;
      return Response.json({
        state: "open",
        user: { login: state.author },
        head: {
          sha: lagging ? initial : state.head,
          ref: state.branch,
          repo: {
            full_name: state.fork
              ? "someone/fork"
              : path.split("/").slice(2, 4).join("/"),
            default_branch: state.defaultBranch,
            archived: state.archived,
          },
        },
        base: { ref: state.baseBranch },
        commits: commits.length,
      });
    }
    if (path.endsWith("/commits"))
      return Response.json(
        commits.filter((sha) => sha !== state.hidden).map((sha) => ({ sha }))
      );
    if (path.endsWith("/reviews"))
      return Response.json([
        { id: 8, state: state.draft ? "PENDING" : "COMMENTED" },
      ]);
    if (path.endsWith("/comments")) {
      const hook = state.onComments;
      state.onComments = undefined;
      await hook?.();
      return Response.json([
        ...[1, 3].map((id) => ({
          id,
          original_commit_id: initial,
          path: "a",
          body: "finding",
          diff_hunk: "context",
        })),
        ...state.replies.map((id) => ({
          id,
          user: { login: state.login },
          pull_request_review_id: 8,
          body: state.body,
          in_reply_to_id: id === 4 ? 3 : 1,
        })),
        ...posted,
      ]);
    }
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
  const start = () =>
    createWorker(
      targets ? { ...config, targets } : config,
      db,
      runner,
      send,
      async () => {}
    );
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
    selected,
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

test("the repo file accepts only the five approved remotes with pinned checks", () => {
  const profile = { image: "a".repeat(64), command: "bun test" };
  const entries = ["stayble", "relay", ".loom", "pulldash", "sharedle"].map(
    (name) => ["starkedev/" + name, profile]
  );
  expect(parseRepositories(Object.fromEntries(entries))).toHaveLength(5);
  for (const bad of [
    null,
    {},
    [],
    { "starkedev/board": profile },
    { "aidan-starke/relay": profile },
    { "starkedev/relay": { ...profile, command: " " } },
    { "starkedev/sharedle": { ...profile, image: "latest" } },
  ])
    expect(() => parseRepositories(bad)).toThrow();
  expect(() =>
    agentRoutes({ PULLDASH_AGENT_REPOS_FILE: "relative" })
  ).toThrow();
  expect(() =>
    agentRoutes({
      PULLDASH_AGENT_REPOS_FILE: "/unused",
      PULLDASH_AGENT_REPO: config.repo,
    })
  ).toThrow();
});

test("two repositories use independent checks, claims and review baselines for the same PR and reply numbers", async () => {
  const loom = "starkedev/.loom",
    relay = "starkedev/relay";
  const profiles = {
    [loom]: { image: "a".repeat(64), command: "loom checks" },
    [relay]: { image: "b".repeat(64), command: "relay checks" },
  };
  const { worker, start, selected, state, submit } = fixture(
    parseRepositories(profiles)
  );
  const read = async (repo: string, path: string) =>
    worker.app.request("/" + path + "?repo=" + repo + "&pr=1&roots=1,3", {
      headers,
    });
  expect(await (await read(loom, "enabled")).json()).toEqual({ enabled: true });
  expect(await (await read("starkedev/pulldash", "enabled")).json()).toEqual({
    enabled: false,
  });
  expect((await read(config.repo, "status")).status).toBe(409);
  expect((await submit()).status).toBe(409);
  state.branch = "bugfix";
  for (const field of ["baseBranch", "defaultBranch"] as const) {
    for (const value of [undefined, "", "bugfix"]) {
      state[field] = value;
      expect((await read(loom, "preflight")).status).toBe(409);
    }
    state[field] = "main";
  }
  for (const flag of ["archived", "fork"] as const) {
    state[flag] = true;
    expect((await submit({ ...group, repo: loom })).status).toBe(409);
    state[flag] = false;
  }
  state.author = "other";
  expect((await submit({ ...group, repo: loom })).status).toBe(409);
  state.author = config.author;
  expect((await submit({ ...group, repo: loom })).status).toBe(202);
  await worker.settle();
  expect((await (await read(loom, "preflight")).json()).baseline).toBe(fix);
  expect((await (await read(relay, "preflight")).json()).baseline).toBeNull();
  expect((await (await read(relay, "status")).json()).jobs).toHaveLength(0);
  state.head = initial;
  state.tip = next;
  state.lost = true;
  expect((await submit({ ...group, repo: relay })).status).toBe(202);
  await worker.settle();
  expect(selected).toEqual([
    [loom, profiles[loom]],
    [relay, profiles[relay]],
  ]);
  expect((await (await read(relay, "status")).json()).jobs[0].status).toBe(
    "failed"
  );
  expect((await (await read(loom, "status")).json()).jobs[0].status).toBe(
    "done"
  );
  const restarted = start();
  const result = await restarted.app.request("/jobs", {
    method: "POST",
    headers,
    body: JSON.stringify({ ...group, repo: relay }),
  });
  expect(result.status).toBe(200);
  await restarted.settle();
  expect((await (await read(relay, "status")).json()).jobs[0]).toMatchObject({
    status: "done",
    tip: next,
  });
  expect((await (await read(loom, "status")).json()).jobs[0].tip).toBe(fix);
});

test("browser and CLI share one queue, previews reject edits and older actions survive the status limit", async () => {
  const { worker, state, db } = fixture();
  const s = worker.service,
    repo = config.repo;
  const change = async (reply: number, revision: number, remove = false) =>
    worker.app.request("/queue", {
      method: "POST",
      headers,
      body: JSON.stringify({ repo, pr: 1, reply, revision, remove }),
    });
  expect((await change(2, 0)).status).toBe(200);
  const first = await s.preview(repo, 1, "a");
  expect(first.replies).toMatchObject([
    { root: 1, reply: 2, body: "please fix" },
  ]);
  expect((await change(4, 0)).status).toBe(409);
  await s.change(repo, 1, 4, false, initial);
  expect(
    (await (await worker.app.request("/status" + query, { headers })).json())
      .queue.replies
  ).toEqual(group.replies);
  await s.change(repo, 1, 4, true, initial);
  expect(s.states(repo, 1).get(4)).toBe("removed");
  await expect(s.start(repo, 1, "a", initial, first.preview)).rejects.toThrow(
    "Preview changed"
  );
  const current = await s.preview(repo, 1, "a");
  state.body = "edited";
  await expect(s.start(repo, 1, "a", initial, current.preview)).rejects.toThrow(
    "Preview changed"
  );
  state.body = "please fix";
  await expect(s.start(repo, 1, "b", initial, current.preview)).rejects.toThrow(
    "Preview changed"
  );
  const id = await s.start(repo, 1, "a", initial, current.preview);
  expect(s.selection(repo, 1).replies).toHaveLength(0);
  await worker.settle();
  expect(state.pushes).toBe(1);
  await expect(s.change(repo, 1, 2, false, fix)).rejects.toThrow(
    "Already submitted"
  );
  for (let i = 0; i < 21; i++)
    db.run("INSERT INTO jobs VALUES(?,?,1,'done',?)", [
      String(i),
      repo,
      JSON.stringify({ job: { id: String(i), replies: [] } }),
    ]);
  expect(s.jobs(repo, 1).at(-1)).toMatchObject({
    id,
    status: "done",
    confirmedPush: fix,
    startedAt: expect.any(String),
    acceptedAt: expect.any(String),
    completedAt: expect.any(String),
    fixProvider: "Codex",
    reviewProvider: "Claude",
  });
  expect(JSON.stringify(s.jobs(repo, 1))).not.toContain("builder");
});
test("unconfirmed pushes stay distinct from a verified push with a failed publication", async () => {
  for (const failPush of [true, false]) {
    const { state, submit, worker } = fixture();
    state.failPush = failPush;
    state.lost = true;
    await submit();
    await worker.settle();
    const job = worker.service.jobs(config.repo, 1)[0];
    expect(job.status).toBe("failed");
    expect(job.confirmedPush).toBe(failPush ? undefined : fix);
  }
});

test("a restart during preparation prepares again, or releases the comments if the branch moved", async () => {
  for (const moved of [false, true]) {
    const { worker, submit, status, state, prepared, posted, start, db } =
      fixture();
    state.paused = "Codex";
    await submit();
    await worker.settle();
    state.paused = "";
    if (moved) state.head = fix;
    db.run(
      "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
    );
    await start().settle();
    if (!moved) {
      expect(await status()).toMatchObject({ status: "done", tip: fix });
      expect(prepared).toHaveLength(2);
      expect(state.pushes).toBe(1);
      expect(posted).toHaveLength(4);
      continue;
    }
    expect(await status()).toMatchObject({
      status: "failed",
      retryable: false,
    });
    expect((await status()).error).toContain("PR moved");
    expect(prepared).toHaveLength(1);
    expect(worker.service.selection(config.repo, 1).replies).toEqual(
      group.replies
    );
    state.tip = next;
    expect((await submit({ ...group, head: fix })).status).toBe(202);
    await worker.settle();
    expect((await status()).status).toBe("done");
  }
});

test("a rejected push is prepared again from the browser or CLI, keeping its claims until it lands", async () => {
  for (const cli of [false, true]) {
    const { worker, submit, status, state, prepared, posted } = fixture();
    const retry = async (pauseId?: string) => {
      if (cli)
        await worker.service.restart(
          config.repo,
          1,
          (await status()).id,
          initial,
          pauseId
        );
      else await submit({ ...group, pauseId });
      await worker.settle();
    };
    state.failPush = true;
    await submit();
    await worker.settle();
    await retry();
    expect(await status()).toMatchObject({ status: "failed", retryable: true });
    expect(worker.service.selection(config.repo, 1).replies).toEqual([]);
    state.paused = "Codex";
    await retry();
    const paused = await status();
    expect(paused).toMatchObject({ status: "paused", stage: "Codex fix" });
    state.paused = "";
    state.failPush = false;
    await retry(paused.pauseId);
    expect(await status()).toMatchObject({ status: "done", tip: fix });
    expect(prepared).toHaveLength(4);
    expect(state.pushes).toBe(1);
    expect(posted).toHaveLength(4);
  }
});

test("an unconfirmed push that landed is finished without another fix", async () => {
  const { worker, submit, status, state, prepared, posted } = fixture();
  state.losePush = true;
  await submit();
  await worker.settle();
  expect((await status()).status).toBe("failed");
  await submit();
  await worker.settle();
  expect(await status()).toMatchObject({ status: "done", confirmedPush: fix });
  expect(prepared).toHaveLength(1);
  expect(state.pushes).toBe(1);
  expect(posted).toHaveLength(4);
});

test("resuming on an unexpected head stops, and gives comments back only when the fix did not land", async () => {
  const landed = { tip: fix, moved: next, kept: true };
  const rewritten = [initial, next];
  const cases: (typeof landed &
    Partial<ReturnType<typeof fixture>["state"]>)[] = [
    { ...landed, failPush: true, history: rewritten, kept: false },
    // The push returned or its commit is listed, then a commit went on top.
    { ...landed, onTop: next, history: rewritten },
    { ...landed, onTop: next, losePush: true },
    // The list is missing a commit, so it proves nothing.
    { ...landed, onTop: next, losePush: true, hidden: fix },
    // The push was verified and a reply posted.
    { ...landed, lost: true },
    // The fix was removed on purpose.
    { ...landed, lost: true, moved: initial },
    // No change was needed, and a reply already says so.
    { ...landed, lost: true, tip: initial, moved: fix },
  ];
  for (const { kept, moved, ...setup } of cases)
    for (const crash of [false, true]) {
      const { worker, submit, status, state, prepared, db, start } = fixture();
      const s = worker.service;
      Object.assign(state, setup);
      await submit();
      await worker.settle();
      state.head = moved;
      const { id } = await status();
      if (crash) {
        db.run(
          "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
        );
        await start().settle();
      } else {
        await s.restart(config.repo, 1, id, moved);
        await worker.settle();
      }
      expect(s.jobs(config.repo, 1)[0]).toMatchObject({
        id,
        status: "failed",
        retryable: kept,
        error: expect.stringMatching(/PR moved|Incomplete/),
      });
      expect(prepared).toHaveLength(1);
      const owners = () => db.query("SELECT DISTINCT job FROM claims").all();
      if (kept) {
        expect(s.selection(config.repo, 1).replies).toEqual([]);
        expect(owners()).toEqual([{ job: id }]);
        state.head = setup.tip;
        await submit();
        await worker.settle();
        expect(await status()).toMatchObject({ id, status: "done" });
        expect(prepared).toHaveLength(1);
        continue;
      }
      expect(s.selection(config.repo, 1).replies).toEqual(group.replies);
      await expect(s.restart(config.repo, 1, id, moved)).rejects.toThrow(
        "Cannot restart"
      );
      state.failPush = false;
      const again = { ...group, head: moved };
      expect((await submit(again)).status).toBe(202);
      expect((await submit(again)).status).toBe(200);
      await worker.settle();
      expect(prepared).toHaveLength(2);
      expect(owners()).toEqual([{ job: (await status()).id }]);
      expect(owners()).not.toEqual([{ job: id }]);
    }
});

test("a landed earlier attempt keeps its claims after a later attempt is rejected", async () => {
  const { worker, submit, status, state, db } = fixture();
  state.failPush = true;
  await submit();
  await worker.settle();
  state.tip = "d".repeat(40);
  await submit();
  await worker.settle();
  state.head = next;
  await submit();
  await worker.settle();
  expect(await status()).toMatchObject({ status: "failed", retryable: true });
  expect(db.query("SELECT reply FROM claims").all()).toHaveLength(2);
});

test("a newer group gives back the replies of an older one unless its fix landed", async () => {
  for (const { kept, during, unanswered, ...setup } of [
    { failPush: true, kept: false },
    { paused: "Codex", kept: false },
    // No change was needed, but nobody was told. The tip is the original head.
    { failPush: true, kept: false, unanswered: true },
    { losePush: true, kept: true },
    { paused: "Claude", kept: true },
    // The older group runs again while the newer one reads the commit list.
    { failPush: true, kept: true, during: true },
  ]) {
    const { worker, submit, status, state, db } = fixture();
    const s = worker.service;
    Object.assign(state, setup);
    await submit();
    await worker.settle();
    if (unanswered)
      db.run("UPDATE jobs SET data=json_set(data,'$.job.tip',?)", [initial]);
    const older = await status();
    Object.assign(state, { failPush: false, losePush: false, paused: "" });
    if (during)
      state.onComments = async () => {
        state.losePush = true;
        await submit();
        await worker.settle();
      };
    const newer = {
      ...group,
      head: state.head,
      replies: [{ root: 1, reply: 6 }],
    };
    expect((await submit(newer)).status).toBe(202);
    // The newer group stops at once when the branch moved under it.
    const queued = s.selection(config.repo, 1).replies;
    expect(queued.filter((r) => r.reply !== 6)).toEqual(
      kept ? [] : group.replies
    );
    expect(
      db.query("SELECT reply FROM claims WHERE job=?").all(older.id)
    ).toHaveLength(kept ? 2 : 0);
    await worker.settle();
    if (!kept)
      expect(s.jobs(config.repo, 1)[1]).toMatchObject({
        status: "failed",
        retryable: false,
        pauseId: undefined,
        error: expect.stringContaining("newer group"),
      });
  }
});

test("replies an earlier version stranded return to the queue once", async () => {
  const { worker, submit, state, db, start } = fixture();
  state.paused = "Codex";
  await submit();
  await worker.settle();
  db.run(
    "UPDATE jobs SET state='failed',data=json_set(data,'$.job.status','failed','$.job.retryable',json('false'),'$.job.error','Interrupted before push. Inspect and start a new group.')"
  );
  const s = start().service;
  expect(s.selection(config.repo, 1).replies).toEqual(group.replies);
  await s.change(config.repo, 1, 2, true);
  start();
  expect(s.selection(config.repo, 1).replies).toEqual([group.replies[1]]);
});

test("a queue past the group limit sends the first 30 and keeps the rest", async () => {
  const { worker, state, db } = fixture();
  const s = worker.service;
  state.tip = initial;
  state.replies = Array.from({ length: 32 }, (_, i) => 50 + i);
  for (const reply of state.replies)
    db.run(
      "INSERT INTO pull_queue(author,repo,pr,reply,root,state) VALUES('owner',?,1,?,1,'queued')",
      [config.repo, reply]
    );
  const { preview, replies } = await s.preview(config.repo, 1, "a");
  expect(replies).toHaveLength(30);
  await s.start(config.repo, 1, "a", initial, preview);
  await worker.settle();
  expect(s.jobs(config.repo, 1)[0].status).toBe("done");
  expect(s.selection(config.repo, 1).replies.map((r) => r.reply)).toEqual([
    80, 81,
  ]);
});

test("draft replies stay out of both the shared queue and worker context", async () => {
  const { state, worker, submit, prepared } = fixture();
  state.draft = true;
  await expect(
    worker.service.change(config.repo, 1, 2, false, initial)
  ).rejects.toThrow("published reply");
  expect((await submit()).status).toBe(409);
  expect(prepared).toEqual([]);
});
