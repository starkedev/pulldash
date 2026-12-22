import { test, expect } from "bun:test";
import { Hono } from "hono";
import { CheckFailed } from "./runner";
import { ProviderPaused } from "./t3";
import { Database } from "bun:sqlite";
import { agentRoutes, createWorker, parseRepositories } from "./jobs";
const config = {
  repo: "owner/project",
  author: "owner",
  origin: "https://pull.example.org",
  verify: async (token: string) => token === "fixture",
  token: "fixture",
  prefix: "feature/",
};
const headers = {
  "Cf-Access-Jwt-Assertion": "fixture",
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
    replyError: 0,
    branch: "feature/test",
    archived: false,
    defaultBranch: "main" as string | undefined,
    baseBranch: "main" as string | undefined,
    fork: false,
    author: config.author,
    stale: false,
    preparationFails: false,
    recording: undefined as import("./runner").Recording | undefined,
    paused: "",
    pushes: 0,
    oldHeadReads: 0,
    fallback: false,
    reuseThread: false,
    loseReview: false,
    closed: false,
    checksFail: false,
    pushFails: "" as "" | "rejected" | "unanswered",
    commits: undefined as string[] | undefined,
    commitOnTop: false,
    // What GitHub answers about a commit that was never pushed.
    unknownCommit: 404,
    noEdits: false,
    afterFix: {} as { head?: string; closed?: boolean },
    ignoreBaseline: false,
    hold: undefined as { reached(): void; until: Promise<void> } | undefined,
    reviews: [] as unknown[],
    replies: [2, 4, 6, 8],
    body: "please fix",
    preparing: undefined as (() => void) | undefined,
  };
  const baselines: string[] = [];
  const delivered = new Set([initial]);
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
      baselines.push(baseline);
      state.preparing?.();
      if (state.checksFail) throw new CheckFailed(_repo);
      if (state.preparationFails) throw Error("preparation failed");
      if (state.paused === "Codex") throw new ProviderPaused("Codex");
      if (state.stale) state.head = next;
      const tip = state.noEdits ? head : state.tip;
      return {
        run: state.fallback ? { ...fixRun, provider: "agy" as const } : fixRun,
        summary: "summary",
        recording: state.recording,
        tip,
        patch: baseline === tip ? "" : baseline + ".." + tip,
        baseline: state.ignoreBaseline ? head : baseline,
        async push() {
          state.pushes++;
          if (state.pushFails === "rejected") throw Error("push failed");
          expect(state.head).toBe(head);
          state.head = state.tip;
          delivered.add(state.tip);
          if (state.commitOnTop) state.head = next;
          if (state.pushFails) throw Error("connection lost");
        },
        // Runs between the last check before a push and the one after it.
        dispose() {
          Object.assign(state, state.afterFix);
        },
      };
    },
    async review(context: string, patch: string) {
      if (Array.isArray(JSON.parse(context)))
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
    const commits =
      state.commits ??
      [initial, fix, next].slice(
        0,
        [initial, fix, next].indexOf(state.head) + 1
      );
    if (path.endsWith("/1")) {
      const lagging = state.pushes > 0 && state.oldHeadReads > 0;
      if (lagging) state.oldHeadReads--;
      return Response.json({
        state: state.closed ? "closed" : "open",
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
    if (path.includes("/commits/"))
      return delivered.has(path.split("/").at(-1)!)
        ? Response.json({})
        : Response.json({}, { status: state.unknownCommit });
    if (path.endsWith("/commits"))
      return Response.json(commits.map((sha) => ({ sha })));
    const { hold } = state;
    if (hold && path.endsWith("/reviews")) {
      state.hold = undefined;
      hold.reached();
      await hold.until;
    }
    if (path.endsWith("/reviews"))
      return Response.json([
        { id: 88, state: "COMMENTED", body: "**Claude · Review** of abcd" },
        { id: 89, state: "PENDING" },
        ...state.reviews,
      ]);
    if (path.includes("/issues/"))
      return Response.json([
        { id: 2, user: { login: "owner" }, body: "screenshots" },
        { id: 7, user: { login: "someone" }, body: "ignore me" },
      ]);
    if (path.endsWith("/comments"))
      return Response.json([
        {
          id: 99,
          user: { login: "owner" },
          pull_request_review_id: 89,
          in_reply_to_id: 1,
          body: "unsent draft",
        },
        ...[1, 3].map((id) => ({
          id,
          original_commit_id: initial,
          path: "a",
          body: "finding",
          user: { login: "owner" },
          pull_request_review_id: 88,
          diff_hunk: "context",
        })),
        ...state.replies.map((id) => ({
          id,
          user: { login: state.login },
          body: state.body,
          in_reply_to_id: id === 4 ? 3 : 1,
        })),
        ...posted,
      ]);
    if (init.method === "POST" && path.endsWith("/replies")) {
      if (state.replyError)
        return Response.json({}, { status: state.replyError });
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
              "Cf-Access-Jwt-Assertion": "fixture",
              Referer: config.origin + "/project/1",
            },
          }
        )
      ).json()
    ).jobs[0];
  const inbox = async () =>
    await (await worker.app.request("/inbox" + query, { headers })).json();
  const post = (path: string, body: unknown) =>
    worker.app.request("/" + path, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  // Submit everything in the inbox, then wait for the job to stop.
  const sendAll = async (message = "") => {
    const id = crypto.randomUUID();
    const response = await post("send", {
      repo: config.repo,
      pr: 1,
      id,
      message,
      ...(await inbox()),
    });
    expect(response.status).toBe(202);
    await worker.settle();
    return status();
  };
  const resume = async () => {
    const { id, pauseId } = await status();
    const response = await post("resume", {
      repo: config.repo,
      pr: 1,
      id,
      pauseId,
    });
    expect(response.status).toBe(200);
    await worker.settle();
    return status();
  };
  return {
    inbox,
    post,
    sendAll,
    resume,
    baselines,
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
    { "Cf-Access-Jwt-Assertion": "wrong" },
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
test("availability requires the same origin and Access account as status", async () => {
  const { worker } = fixture();
  const browser = {
    Referer: config.origin + "/project/1",
    "Cf-Access-Jwt-Assertion": "fixture",
  };
  const cases: [HeadersInit, boolean][] = [
    [{}, false],
    [{ Referer: "https://private.example.org/project/1" }, false],
    [{ ...browser, Origin: "https://other.invalid" }, false],
    [{ ...browser, "Cf-Access-Jwt-Assertion": "wrong" }, false],
    [{ Referer: browser.Referer }, false],
    [browser, true],
  ];
  for (const [requestHeaders, allowed] of cases) {
    const get = (path: string) =>
      worker.app.request(path + query, { headers: requestHeaders });
    const enabled = await get("/enabled");
    expect(enabled.status).toBe(200);
    expect(enabled.headers.get("Cache-Control")).toBe("no-store");
    expect(await enabled.json()).toEqual({ enabled: allowed });
    expect((await get("/status")).status).toBe(allowed ? 200 : 403);
  }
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
  const history = await (
    await worker.app.request("/status" + query, { headers })
  ).json();
  expect(history.jobs).toHaveLength(2);
  expect(history.jobs[0].patch).toBe(patch);
  expect(history.jobs[1].comments).toHaveLength(4);
  expect(history.jobs[1]).not.toHaveProperty("patch");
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
test("resuming a rejected reply retries publication without repeating the fix", async () => {
  const { state, sendAll, resume, posted, prepared, reviewed } = fixture();
  state.replyError = 403;
  expect(await sendAll()).toMatchObject({ status: "failed", retryable: true });
  expect(posted).toHaveLength(0);
  state.replyError = 0;
  expect((await resume()).status).toBe("done");
  expect(prepared).toHaveLength(1);
  expect(state.pushes).toBe(1);
  expect(reviewed).toHaveLength(1);
  expect(posted.map((c) => c.in_reply_to_id)).toEqual([1, 3, 1, 3]);
});
test("a timeout or server error still requires reconciliation before publishing", async () => {
  for (const status of [408, 503]) {
    const { state, sendAll, resume, posted } = fixture();
    state.replyError = status;
    expect((await sendAll()).status).toBe("failed");
    state.replyError = 0;
    expect((await resume()).error).toContain("Uncertain reply");
    expect(posted).toHaveLength(0);
  }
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
        headers: { ...headers, "Cf-Access-Jwt-Assertion": "wrong" },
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
    { "starkedev/relay": { ...profile, record: 1 } },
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
test("send claims only human comments once, including overlapping GitHub IDs and standalone instructions", async () => {
  const { worker, prepared, posted } = fixture();
  const inbox = async () =>
    await (await worker.app.request("/inbox" + query, { headers })).json();
  const send = (payload: unknown) =>
    worker.app.request("/send", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
  const first = {
    repo: config.repo,
    pr: 1,
    id: crypto.randomUUID(),
    ...(await inbox()),
    message: "also check this",
  };
  expect(first.ids).toEqual([-2, 2, 4, 6, 8]);
  expect((await send({ ...first, ids: [2] })).status).toBe(409);
  expect((await send(first)).status).toBe(202);
  await worker.settle();
  expect((await send(first)).status).toBe(200);
  expect(prepared).toHaveLength(1);
  expect(prepared[0]).toContain("screenshots");
  expect(prepared[0]).toContain("also check this");
  expect(prepared[0]).not.toContain("ignore me");
  expect(posted.length).toBe(0);
  const next = { ...first, ...(await inbox()), id: crypto.randomUUID() };
  expect(next.ids).toEqual([]);
  expect((await send({ ...next, message: " " })).status).toBe(409);
  expect((await send(next)).status).toBe(202);
  await worker.settle();
  expect(prepared).toHaveLength(2);
  expect(posted.length).toBe(0);
});
test("comment-only sends retain the selection after a failed branch check", async () => {
  const { worker, state, prepared } = fixture();
  const data = {
    repo: config.repo,
    pr: 1,
    id: crypto.randomUUID(),
    head: initial,
    ids: [-2, 2, 4, 6, 8],
    message: "",
  };
  const send = () =>
    worker.app.request("/send", {
      method: "POST",
      headers,
      body: JSON.stringify(data),
    });
  state.branch = "main";
  expect((await send()).status).toBe(409);
  state.branch = "feature/test";
  expect((await send()).status).toBe(202);
  await worker.settle();
  expect(prepared).toHaveLength(1);
});

test("preparation failure releases inputs but replay of the same receipt cannot launch work", async () => {
  const { worker, state, prepared } = fixture();
  state.preparationFails = true;
  const data = {
    repo: config.repo,
    pr: 1,
    id: crypto.randomUUID(),
    head: initial,
    ids: [-2, 2, 4, 6, 8],
    message: "private",
  };
  const send = () =>
    worker.app.request("/send", {
      method: "POST",
      headers,
      body: JSON.stringify(data),
    });
  expect((await send()).status).toBe(202);
  await worker.settle();
  expect(await (await send()).json()).toMatchObject({ status: "failed" });
  expect(prepared).toHaveLength(1);
  expect(
    await (await worker.app.request("/inbox" + query, { headers })).json()
  ).toMatchObject({ ids: data.ids });
});

test("recordings require Access and an exact PR and job, outside polling and public replies", async () => {
  const { worker, state, posted } = fixture();
  const video = new TextEncoder().encode("private video");
  state.recording = { video };
  const id = crypto.randomUUID();
  const data = {
    repo: config.repo,
    pr: 1,
    id,
    head: initial,
    ids: [-2, 2, 4, 6, 8],
    message: "Record the app",
  };
  expect(
    (
      await worker.app.request("/send", {
        method: "POST",
        headers,
        body: JSON.stringify(data),
      })
    ).status
  ).toBe(202);
  await worker.settle();
  const path = "/recording" + query + "&id=" + id;
  expect((await worker.app.request(path)).status).toBe(403);
  for (const wrong of [path + "a", path.replace("pr=1", "pr=2")])
    expect((await worker.app.request(wrong, { headers })).status).toBe(404);
  const response = await worker.app.request(path, { headers });
  expect(response.headers.get("content-type")).toBe("video/webm");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.bytes()).toEqual(video);
  const status = await (
    await worker.app.request("/status" + query + "&summary=1", { headers })
  ).json();
  expect(status.jobs[0].recorded).toBe(true);
  expect(status.jobs[0].recording).toBeUndefined();
  expect(posted).toEqual([]);
});

test("a baseline lost to a rebase falls back to the current head", async () => {
  const { state, sendAll, submit, worker, baselines } = fixture();
  await submit();
  await worker.settle();
  const rebased = "d".repeat(40);
  state.head = rebased;
  state.tip = next;
  state.commits = [rebased];
  const preflight = await worker.app.request(
    "/preflight" + query + "&roots=1",
    { headers }
  );
  expect((await preflight.json()).baseline).toBeNull();
  const again = await submit({
    ...group,
    head: rebased,
    baseline: rebased,
    replies: [{ root: 1, reply: 6 }],
  });
  expect(again.status).toBe(202);
  await worker.settle();

  // Only the runner has the full history, so its choice is the one recorded.
  const amended = "e".repeat(40);
  state.head = amended;
  state.tip = fix;
  state.commits = [amended];
  state.ignoreBaseline = true;
  expect(await sendAll()).toMatchObject({ status: "done", baseline: amended });
  expect(baselines).toEqual([initial, rebased, next]);
});

test("an ineligible PR has an empty inbox instead of an error", async () => {
  const { state, inbox, post } = fixture();
  for (const change of [{ closed: true }, { author: "someone" }]) {
    Object.assign(state, { closed: false, author: config.author }, change);
    expect(await inbox()).toMatchObject({ eligible: false, ids: [] });
    const refused = await post("send", {
      repo: config.repo,
      pr: 1,
      id: crypto.randomUUID(),
      head: initial,
      ids: [],
      message: "check",
    });
    expect(refused.status).toBe(409);
  }
});

test("resuming after an unconfirmed push follows the remote head", async () => {
  const claimed = [-2, 2, 4, 6, 8];
  // The push never landed: make the fix again and push it once.
  {
    const { state, sendAll, resume, inbox, prepared, posted } = fixture();
    state.pushFails = "rejected";
    expect(await sendAll()).toMatchObject({ status: "failed", tip: fix });
    expect((await inbox()).ids).toEqual([]);
    state.pushFails = "";
    state.tip = next;
    expect(await resume()).toMatchObject({ status: "done", tip: next });
    expect(state.head).toBe(next);
    expect(prepared).toHaveLength(2);
    expect(posted).toHaveLength(4);
    expect((await inbox()).ids).toEqual([]);
  }
  // It landed but the answer was lost: finish without another fix.
  {
    const { state, sendAll, resume, prepared } = fixture();
    state.pushFails = "unanswered";
    expect((await sendAll()).status).toBe("failed");
    expect(await resume()).toMatchObject({ status: "done", tip: fix });
    expect(state.pushes).toBe(1);
    expect(prepared).toHaveLength(1);
  }
  // Someone else moved the branch: stop and give the comments back.
  {
    const { state, sendAll, resume, inbox, prepared } = fixture();
    state.pushFails = "rejected";
    await sendAll();
    state.head = next;
    // Only a definite answer shows that the fix is missing.
    for (state.unknownCommit of [500, 403]) {
      expect(await resume()).toMatchObject({
        status: "failed",
        retryable: true,
      });
      expect((await inbox()).ids).toEqual([]);
    }
    state.unknownCommit = 422;
    const stopped = await resume();
    expect(stopped).toMatchObject({ status: "failed", retryable: false });
    expect(stopped.error).toContain("send the comments again");
    expect((await inbox()).ids).toEqual(claimed);
    expect(prepared).toHaveLength(1);
  }
  // The second attempt stops for an unknown reason: keep the claims and allow another.
  {
    const { state, sendAll, resume, inbox } = fixture();
    state.pushFails = "rejected";
    await sendAll();
    state.preparationFails = true;
    expect(await resume()).toMatchObject({ status: "failed", retryable: true });
    expect((await inbox()).ids).toEqual([]);
    state.preparationFails = false;
    state.pushFails = "";
    expect((await resume()).status).toBe("done");
  }
  // The second attempt fails its checks: the stale tip must not hold the claims.
  {
    const { state, sendAll, resume, inbox } = fixture();
    state.pushFails = "rejected";
    await sendAll();
    state.checksFail = true;
    const stopped = await resume();
    expect(stopped).toMatchObject({ status: "failed", retryable: false });
    expect(stopped.tip).toBeUndefined();
    expect((await inbox()).ids).toEqual(claimed);
  }
  // A crash between saving the tip and pushing recovers the same way.
  {
    const { state, sendAll, status, start, db } = fixture();
    state.pushFails = "rejected";
    await sendAll();
    state.pushFails = "";
    db.run(
      "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
    );
    await start().settle();
    expect(await status()).toMatchObject({ status: "done", tip: fix });
  }
});

test("a newer group releases comments from an older one that never finished its fix", async () => {
  const claimed = [-2, 2, 4, 6, 8];
  for (const stop of ["paused", "failed"]) {
    const { state, sendAll, inbox, post, status, worker, prepared } = fixture();
    if (stop === "paused") state.paused = "Codex";
    else state.pushFails = "rejected";
    const old = await sendAll();
    expect(old.status).toBe(stop);
    expect((await inbox()).ids).toEqual([]);
    state.paused = state.pushFails = "";
    if (stop === "failed") {
      state.unknownCommit = 500;
      state.noEdits = true;
      await sendAll("GitHub cannot say yet");
      expect((await inbox()).ids).toEqual([]);
      state.noEdits = false;
      state.unknownCommit = 404;
    }
    const before = prepared.length;
    await sendAll("newer");
    expect((await inbox()).ids).toEqual(claimed);
    await post("resume", {
      repo: config.repo,
      pr: 1,
      id: old.id,
      pauseId: old.pauseId,
    });
    await worker.settle();
    expect(prepared).toHaveLength(before + 1);
    state.tip = next;
    await sendAll();
    expect((await status()).replies).toHaveLength(5);
    await worker.settle();
    expect(prepared).toHaveLength(before + 2);
    expect((await inbox()).ids).toEqual([]);
  }
  // A fix that reached the branch keeps its comments: they were handled.
  for (const stop of ["paused", "failed"]) {
    const { state, sendAll, inbox } = fixture();
    if (stop === "paused") state.paused = "Claude";
    else state.pushFails = "unanswered";
    expect(await sendAll()).toMatchObject({ status: stop, tip: fix });
    state.paused = state.pushFails = "";
    await sendAll("newer");
    expect((await inbox()).ids).toEqual([]);
  }
});

test("a fix that landed keeps its comments when the branch moves on", async () => {
  type Fixture = ReturnType<typeof fixture>;
  const landed = async ({ state, sendAll }: Fixture) => {
    state.pushFails = "unanswered";
    await sendAll();
    state.pushFails = "";
  };
  const cases: Record<string, (f: Fixture) => Promise<unknown>> = {
    async "answer lost, then resumed"(f) {
      await landed(f);
      f.state.head = next;
      const stopped = await f.resume();
      expect(stopped).toMatchObject({ status: "failed", tip: fix });
      expect(stopped.error).toStartWith("PR moved. Check the branch");
    },
    async "answer lost, then restarted"(f) {
      await landed(f);
      f.state.head = next;
      f.db.run(
        "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
      );
      await f.start().settle();
    },
    async "answer lost, then rebased and resumed"(f) {
      await landed(f);
      f.state.head = "d".repeat(40);
      f.state.commits = [f.state.head];
      expect((await f.resume()).error).toStartWith("PR moved. Check");
    },
    async "answer lost, then rebased before a newer group"(f) {
      await landed(f);
      f.state.head = "d".repeat(40);
      f.state.commits = [f.state.head];
      f.state.tip = next;
      await f.sendAll("newer");
    },
    async "answer lost, and GitHub serves the old PR"(f) {
      f.state.oldHeadReads = 100;
      f.state.commits = [initial];
      await landed(f);
      expect((await f.resume()).error).toContain("still updating");
      await f.sendAll("newer");
      f.state.oldHeadReads = 0;
    },
    async "answer lost, then two newer groups and a rebase"(f) {
      await landed(f);
      f.state.tip = next;
      await f.sendAll("second");
      f.state.commits = [next];
      await f.sendAll("third");
    },
    async "push confirmed, then a commit and a rebase"(f) {
      f.state.commitOnTop = true;
      await f.sendAll();
      f.state.commits = [next];
      await f.resume();
      f.state.tip = next;
      await f.sendAll("newer");
    },
    async "push confirmed, but GitHub keeps serving the old head"(f) {
      f.state.oldHeadReads = 100;
      await f.sendAll();
      expect((await f.resume()).error).toContain("still updating");
      await f.sendAll("newer");
      f.state.oldHeadReads = 0;
    },
  };
  for (const [name, play] of Object.entries(cases)) {
    const f = fixture();
    await play(f);
    const fixes = f.prepared.filter((p) => p.includes("please fix"));
    expect([name, (await f.inbox()).ids, fixes.length]).toEqual([name, [], 1]);
  }
});

test("an answer without edits gives its comments back if it was never posted", async () => {
  const claimed = [-2, 2, 4, 6, 8];
  // The branch moves before the answer is posted.
  {
    const { state, sendAll, inbox, posted } = fixture();
    state.noEdits = true;
    state.afterFix = { head: next };
    expect(await sendAll()).toMatchObject({
      status: "failed",
      retryable: false,
    });
    expect(posted).toHaveLength(0);
    expect((await inbox()).ids).toEqual(claimed);
  }
  // It stops for another reason, then a newer group ends its chance to resume.
  for (const answered of [false, true]) {
    const { state, sendAll, inbox } = fixture();
    state.noEdits = true;
    if (answered) state.lost = true;
    else state.afterFix = { closed: true };
    const stopped = await sendAll();
    expect(stopped).toMatchObject({ status: "failed", retryable: true });
    // Nothing was pushed, so nothing may say so.
    if (!answered) expect(stopped.stage).toBe("Checking push");
    state.closed = false;
    state.afterFix = {};
    expect((await inbox()).ids).toEqual([]);
    await sendAll("newer");
    expect((await inbox()).ids).toEqual(answered ? [] : claimed);
  }
});

test("a retry during acceptance gets the first request's answer", async () => {
  const { state, inbox, post, worker } = fixture();
  const data = {
    repo: config.repo,
    pr: 1,
    id: crypto.randomUUID(),
    message: "do it",
    ...(await inbox()),
  };
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.hold = { reached: reached.resolve, until: release.promise };
  const first = post("send", data);
  await reached.promise;
  // On its own the retry would now be refused, because the branch moved.
  state.head = next;
  const retry = post("send", data);
  await inbox();
  await inbox();
  release.resolve();
  expect([(await first).status, (await retry).status]).toEqual([202, 202]);
  await worker.settle();
});

test("submitted review summaries are sent once without colliding with other comments", async () => {
  const { state, sendAll, inbox, prepared, posted } = fixture();
  const owner = { login: "owner" };
  const summary = -(2 ** 52 + 2);
  state.reviews = [
    { id: 2, state: "COMMENTED", user: owner, body: "rename the module" },
    { id: 90, state: "COMMENTED", user: owner, body: "" },
    { id: 91, state: "COMMENTED", user: { login: "other" }, body: "untrusted" },
    { id: 92, state: "PENDING", user: owner, body: "unfinished" },
    { id: 93, state: "COMMENTED", user: owner, body: "**agy · Review** ok" },
  ];
  expect((await inbox()).ids).toEqual([-2, summary, 2, 4, 6, 8]);
  expect((await sendAll()).status).toBe("done");
  expect(prepared[0]).toContain("rename the module");
  for (const text of ["untrusted", "unfinished", "agy · Review"])
    expect(prepared[0]).not.toContain(text);
  // Only inline threads can take a reply.
  expect([...new Set(posted.map((p) => p.in_reply_to_id))]).toEqual([1, 3]);
  expect((await inbox()).ids).toEqual([]);
});

test("a remade or released fix drops the recording of the earlier attempt", async () => {
  const video = new TextEncoder().encode("video");
  const played = { recording: { video }, shown: [true, undefined] };
  const failed = {
    recording: { error: "No app" },
    shown: [undefined, "No app"],
  };
  for (const [first, second] of [
    [played, failed],
    [failed, played],
  ]) {
    const { state, sendAll, resume, worker } = fixture();
    const shown = async (index = 0) => {
      const response = await worker.app.request("/status" + query, { headers });
      const { recorded, recordingError } = (await response.json()).jobs[index];
      return [recorded, recordingError];
    };
    state.pushFails = "rejected";
    state.recording = first.recording;
    await sendAll();
    expect(await shown()).toEqual(first.shown);
    state.recording = second.recording;
    await resume();
    expect(await shown()).toEqual(second.shown);
    // A newer group releases it, whichever way its recording went.
    state.recording = undefined;
    await sendAll("newer");
    expect(await shown(1)).toEqual([undefined, undefined]);
  }
});

// Queue both replies of the usual group and submit them as the CLI does.
async function cliGroup() {
  const f = fixture();
  const s = f.worker.service;
  const { repo } = config;
  for (const { reply } of group.replies)
    await s.change(repo, 1, reply, false, initial);
  const start = async () => {
    const { head, preview } = await s.preview(repo, 1, "a");
    const id = await s.start(repo, 1, "a", head, preview);
    await f.worker.settle();
    return id;
  };
  return {
    ...f,
    s,
    repo,
    submitGroup: start,
    queued: () => s.selection(repo, 1).replies,
    job: () => s.jobs(repo, 1)[0],
  };
}

test("CLI previews reject edits, and older jobs survive the status limit", async () => {
  const { worker, state, db } = fixture();
  const s = worker.service,
    repo = config.repo;
  await s.change(repo, 1, 2, false, initial);
  const first = await s.preview(repo, 1, "a");
  expect(first.replies).toMatchObject([
    { root: 1, reply: 2, body: "please fix" },
  ]);
  await expect(s.change(repo, 1, 4, false, next)).rejects.toThrow(
    "Head changed"
  );
  await s.change(repo, 1, 4, false, initial);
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
  expect(s.selection(repo, 1).replies).toEqual([]);
  expect(s.states(repo, 1).get(2)).toBe("submitted");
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

test("the CLI queue and Send to T3 never submit the same comment twice", async () => {
  const { s, repo, state, sendAll, inbox, queued, submitGroup } =
    await cliGroup();
  const stale = await s.preview(repo, 1, "a");
  state.preparationFails = true;
  await sendAll();
  // The failed send gave everything back, to the browser and the queue.
  expect(queued()).toEqual(group.replies);
  expect((await inbox()).ids).toEqual([-2, 2, 4, 6, 8]);
  state.preparationFails = false;
  state.pushFails = "rejected";
  await sendAll();
  expect(queued()).toEqual([]);
  expect(s.states(repo, 1).get(2)).toBe("submitted");
  await expect(s.start(repo, 1, "a", initial, stale.preview)).rejects.toThrow();
  await expect(s.change(repo, 1, 2, false, initial)).rejects.toThrow(
    "Already submitted"
  );
  await expect(submitGroup()).rejects.toThrow("Select 1–30 threads");
});

test("a CLI group that never pushed returns its replies to the queue", async () => {
  for (const stop of ["failure", "restart"]) {
    const { state, submitGroup, queued, job, inbox, db, start } =
      await cliGroup();
    if (stop === "failure") state.checksFail = true;
    else state.paused = "Codex";
    await submitGroup();
    if (stop === "restart") {
      expect(queued()).toEqual([]);
      db.run(
        "UPDATE jobs SET state='running',data=json_set(data,'$.job.status','running')"
      );
      await start().settle();
    }
    expect(job()).toMatchObject({ status: "failed", retryable: false });
    expect(queued()).toEqual(group.replies);
    expect((await inbox()).ids).toContain(2);
    Object.assign(state, { checksFail: false, paused: "" });
    await submitGroup();
    expect(job()).toMatchObject({ status: "done", confirmedPush: fix });
    expect(queued()).toEqual([]);
  }
});

test("a job shows when it started while its fix is still being prepared", async () => {
  const { state, submitGroup, job } = await cliGroup();
  let during: string | undefined;
  state.preparing = () => (during = job().startedAt);
  await submitGroup();
  expect(during).toBeString();
  expect(job().startedAt).toBe(during);
});

test("the CLI retries a rejected push and resumes a pause without giving up its replies", async () => {
  const { s, repo, state, submitGroup, queued, job, worker, prepared, posted } =
    await cliGroup();
  state.pushFails = "rejected";
  const id = await submitGroup();
  expect(job()).toMatchObject({ status: "failed", retryable: true });
  expect(job().confirmedPush).toBeUndefined();
  expect(queued()).toEqual([]);
  state.pushFails = "";
  state.paused = "Claude";
  await expect(s.restart(repo, 1, id, next)).rejects.toThrow("Head changed");
  await s.restart(repo, 1, id, initial);
  await worker.settle();
  const { status, pauseId, confirmedPush } = job();
  expect({ status, confirmedPush }).toEqual({
    status: "paused",
    confirmedPush: fix,
  });
  state.paused = "";
  await expect(s.restart(repo, 1, id, fix)).rejects.toThrow("Cannot restart");
  await expect(s.restart(repo, 1, id, fix, "other")).rejects.toThrow(
    "Cannot restart"
  );
  await s.restart(repo, 1, id, fix, pauseId);
  await worker.settle();
  expect(job()).toMatchObject({ id, status: "done" });
  expect(prepared).toHaveLength(2);
  expect(posted).toHaveLength(4);
});

test("a newer send returns an unlanded CLI group's replies to the queue", async () => {
  for (const pushFails of ["rejected", "unanswered"] as const) {
    const { state, submitGroup, queued, sendAll } = await cliGroup();
    state.pushFails = pushFails;
    await submitGroup();
    state.pushFails = "";
    state.tip = next;
    state.commits = [initial, fix, next];
    await sendAll("carry on");
    expect(queued()).toEqual(pushFails === "rejected" ? group.replies : []);
  }
});

test("a CLI queue past the group limit sends the first 30 and keeps the rest", async () => {
  const { worker, state, db } = fixture();
  const s = worker.service;
  state.replies = Array.from({ length: 32 }, (_, i) => 50 + i);
  for (const reply of state.replies)
    db.run(
      "INSERT INTO pull_queue(author,repo,pr,reply,root,state) VALUES('owner',?,1,?,1,'queued')",
      [config.repo, reply]
    );
  state.noEdits = true;
  const { preview, replies } = await s.preview(config.repo, 1, "a");
  expect(replies).toHaveLength(30);
  await s.start(config.repo, 1, "a", initial, preview);
  await worker.settle();
  expect(s.jobs(config.repo, 1)[0].status).toBe("done");
  expect(s.selection(config.repo, 1).replies.map((r) => r.reply)).toEqual([
    80, 81,
  ]);
});

test("draft replies stay out of the CLI queue and the worker's context", async () => {
  const { s, repo, submitGroup, prepared } = await cliGroup();
  await expect(s.change(repo, 1, 99, false, initial)).rejects.toThrow(
    "published reply"
  );
  await submitGroup();
  expect(prepared[0]).toContain("please fix");
  expect(prepared[0]).not.toContain("unsent draft");
});

test("Send to T3 leaves out comments a CLI agent posted, unless they are queued", async () => {
  const { worker, state, posted, inbox } = fixture();
  const body = "**Pull agent**\n\nCheck the empty case.";
  const user = { login: config.author };
  posted.push({ id: 50, in_reply_to_id: 1, body, user });
  state.reviews.push({ id: 90, user, state: "COMMENTED", body });
  expect((await inbox()).ids).toEqual([-2, 2, 4, 6, 8]);
  const { replies } = await worker.service.change(
    config.repo,
    1,
    50,
    false,
    initial
  );
  expect(replies).toEqual([{ root: 1, reply: 50 }]);
});
