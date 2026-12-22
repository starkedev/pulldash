import { published } from "../pull/published";
import { ProviderPaused, type Run } from "./t3";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type TestProfile, CheckFailed } from "./runner";
import { Database } from "bun:sqlite";
import { sharedQueue } from "../pull/queue";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

type Config = {
  author: string;
  origin: string;
  key: string;
  token: string;
};
type Target = { repo: string; prefix: string; profile?: TestProfile };
type Runner = {
  prepare(
    repo: string,
    branch: string,
    head: string,
    baseline: string,
    context: string,
    profile?: TestProfile
  ): Promise<{
    run: Run<"Codex" | "agy">;
    tip: string;
    summary: string;
    patch: string;
    push(): Promise<void>;
    dispose?(): Promise<void> | void;
  }>;
  review(
    context: string,
    patch: string
  ): Promise<{ text: string; run: Run<"Claude" | "agy"> }>;
};
type Reply = { root: number; reply: number };
type RequestData = {
  repo: string;
  pr: number;
  head: string;
  baseline: string;
  replies: Reply[];
};
type Provider = "Codex" | "Claude" | "agy";
type Role = "fix" | "review";
type Job = RequestData & {
  id: string;
  status: "running" | "paused" | "failed" | "done";
  pauseId?: string;
  fixRun?: Run<"Codex" | "agy">;
  reviewRun?: Run<"Claude" | "agy">;
  acceptedAt?: string;
  startedAt?: string;
  confirmedPush?: string;
  completedAt?: string;
  stage: string;
  error?: string;
  retryable?: boolean;
  tip?: string;
  patch?: string;
  comments: { id: number; provider: Provider; role: Role }[];
};
type RecordData = {
  job: Job;
  branch: string;
  context: string;
  reviewContext: string;
  summary?: string;
  findings?: string;
  pending?: { root: number; body: string };
  // The push returned, or its commit was seen on the PR.
  pushed?: boolean;
  // Tips from earlier attempts whose push was not confirmed.
  attempts?: string[];
};
type Comment = {
  pull_request_review_id?: number | null;
  id: number;
  user: { login: string };
  body: string;
  in_reply_to_id?: number;
  original_commit_id: string;
  path: string;
  diff_hunk: string;
};
class Problem extends Error {}
class Moved extends Problem {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Problem(message);
}
function positive(n: unknown): n is number {
  return Number.isSafeInteger(n) && Number(n) > 0;
}
function sha(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}
// Pass a complete commit list. A fix that landed is never prepared again, and
// its replies are never given back. A tip equal to the head carries no fix.
function hasLanded(record: RecordData, commits: string[] = []) {
  const j = record.job;
  record.pushed ||= [...(record.attempts ?? []), j.tip].some(
    (tip) => tip && tip !== j.head && commits.includes(tip)
  );
  return !!(
    record.pushed ||
    j.confirmedPush ||
    j.comments.length ||
    record.pending
  );
}
function rootsOf(replies: Reply[]) {
  return [...new Set(replies.map((r) => r.root))];
}

async function readJSON(response: Response) {
  check(
    response.ok && response.body,
    "GitHub request failed. Check permissions and rate limits."
  );
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 4_000_000) {
      await reader.cancel();
      throw new Problem("GitHub response too large.");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function github(
  config: Config & Target,
  send: (url: string, init: RequestInit) => Promise<Response>
) {
  async function request<T>(path: string, body?: string): Promise<T> {
    const response = await send(
      "https://api.github.com/repos/" + config.repo + "/pulls/" + path,
      {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: "Bearer " + config.token,
          Accept: "application/vnd.github+json",
          "User-Agent": "pulldash-worker",
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify({ body }) : undefined,
      }
    );
    return readJSON(response);
  }
  async function list<T>(pr: number, kind: "comments" | "commits" | "reviews") {
    const items: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await request<T[]>(
        pr + "/" + kind + "?per_page=100&page=" + page
      );
      check(Array.isArray(rows), "Invalid GitHub page.");
      items.push(...rows);
      if (rows.length < 100) return items;
    }
    throw new Problem("PR exceeds the page limit.");
  }
  async function pull(pr: number) {
    const data = await request<{
      state: string;
      user: { login: string };
      head: {
        sha: string;
        ref: string;
        repo: {
          full_name: string;
          default_branch: string;
          archived: boolean;
        } | null;
      };
      base: { ref: string };
      commits: number;
    }>(String(pr));
    const h = data.head;
    check(
      data.state === "open" &&
        data.user.login === config.author &&
        h.repo?.full_name === config.repo &&
        h.repo.archived === false &&
        typeof h.repo.default_branch === "string" &&
        h.repo.default_branch.trim() &&
        typeof data.base?.ref === "string" &&
        data.base.ref.trim() &&
        typeof h.ref === "string" &&
        h.ref &&
        !h.ref.startsWith("-") &&
        !/^(main|master)$/.test(h.ref) &&
        h.ref.startsWith(config.prefix) &&
        h.ref !== data.base.ref &&
        h.ref !== h.repo.default_branch &&
        sha(h.sha),
      "Only open, trusted feature branches are eligible."
    );
    return { head: h.sha, branch: h.ref, count: data.commits };
  }
  async function publishedComments(pr: number) {
    const rows = await list<Comment>(pr, "comments");
    if (!rows.some((r) => r.pull_request_review_id != null)) return rows;
    return published(
      rows,
      await list<{ id: number; state: string }>(pr, "reviews")
    );
  }
  async function commitList(pr: number, info: { head: string; count: number }) {
    const commits = (await list<{ sha: string }>(pr, "commits")).map(
      (c) => c.sha
    );
    check(
      commits.length === info.count &&
        commits.every(sha) &&
        commits.at(-1) === info.head,
      "Incomplete or changed commit history."
    );
    return commits;
  }
  async function inspect(pr: number, roots: number[]) {
    check(
      roots.length > 0 && roots.length <= 30 && roots.every(positive),
      "Select 1–30 threads."
    );
    const info = await pull(pr);
    const commits = await commitList(pr, info);
    const comments = await publishedComments(pr);
    const threads = roots.map((root) => {
      const first = comments.find((c) => c.id === root && !c.in_reply_to_id);
      check(first, "Thread is missing from this PR.");
      return {
        first,
        replies: comments.filter((c) => c.in_reply_to_id === root),
      };
    });
    const originals = new Set(threads.map((t) => t.first.original_commit_id));
    const first = threads[0].first.original_commit_id;
    return {
      ...info,
      commits,
      threads,
      suggested: originals.size === 1 && commits.includes(first) ? first : null,
    };
  }
  return {
    pull,
    commitList,
    inspect,
    comments: publishedComments,
    reply: (pr: number, root: number, body: string) =>
      request<Comment>(pr + "/comments/" + root + "/replies", body),
  };
}

function history(db: Database, repo: string) {
  db.run(`CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, repo TEXT, pr INTEGER, state TEXT, data TEXT);
 CREATE UNIQUE INDEX IF NOT EXISTS active ON jobs(repo,pr) WHERE state='running';
 CREATE TABLE IF NOT EXISTS claims(repo TEXT,reply INTEGER,job TEXT,PRIMARY KEY(repo,reply));`);
  // A pre-T3 push may already be on GitHub. Never repeat it or invent a run ID.
  db.run(
    `UPDATE jobs SET state='failed',
       data=json_set(data, '$.job.status', 'failed', '$.job.retryable', json('false'),
                     '$.job.error', 'No T3 record for this earlier fix. Check the branch and replies before starting a new group.')
     WHERE repo=? AND state IN ('running','failed')
       AND json_extract(data,'$.job.tip') IS NOT NULL
       AND json_extract(data,'$.job.fixRun') IS NULL
       AND (state='running' OR json_extract(data,'$.job.retryable')=1)`,
    [repo]
  );
  function records(sql: string, ...args: (string | number)[]) {
    return db
      .query<{ data: string }, (string | number)[]>(
        "SELECT data FROM jobs WHERE repo=? AND " + sql
      )
      .all(repo, ...args)
      .map((row) => JSON.parse(row.data) as RecordData);
  }
  function save(record: RecordData) {
    const j = record.job;
    db.run(
      "INSERT INTO jobs VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,data=excluded.data",
      [j.id, repo, j.pr, j.status, JSON.stringify(record)]
    );
  }
  const insert = db.transaction((record: RecordData) => {
    const j = record.job;
    save(record);
    for (const r of j.replies)
      db.run("INSERT INTO claims VALUES(?,?,?)", [repo, r.reply, j.id]);
  });
  return {
    save,
    insert,
    release: (id: string) =>
      db
        .query<{ reply: number }, [string, string]>(
          "DELETE FROM claims WHERE repo=? AND job=? RETURNING reply"
        )
        .all(repo, id)
        .map((row) => row.reply),
    active: () => records("state='running'"),
    // Stopped groups that still hold replies.
    stopped: () =>
      records(
        "state IN ('paused','failed') AND id IN (SELECT job FROM claims WHERE repo=?)",
        repo
      ),
    recent: (pr: number, summary = false, all = false) => {
      // Keep patches and private thread context out of polling responses.
      const projection = summary
        ? "json_remove(json_extract(data, '$.job'), '$.patch')"
        : "json_extract(data, '$.job')";
      return db
        .query<{ job: string }, [string, number]>(
          `SELECT ${projection} AS job FROM jobs WHERE repo=? AND pr=? ORDER BY rowid DESC LIMIT ${all ? -1 : 20}`
        )
        .all(repo, pr)
        .map((row) => JSON.parse(row.job) as Job);
    },
    baseline: (pr: number) =>
      records(
        "pr=? AND state='done' AND length(json_extract(data,'$.job.patch'))>0 ORDER BY rowid DESC LIMIT 1",
        pr
      )[0]?.job.tip ?? null,
    previous: (data: RequestData) => {
      const existing = records(
        "id=(SELECT job FROM claims WHERE repo=? AND reply=?)",
        repo,
        data.replies[0].reply
      )[0];
      const candidate = existing?.job;
      if (candidate)
        check(
          candidate.pr === data.pr &&
            candidate.head === data.head &&
            candidate.baseline === data.baseline &&
            JSON.stringify(candidate.replies) === JSON.stringify(data.replies),
          "Reply already submitted."
        );
      return existing;
    },
  };
}

export function createWorker(
  config: Config & (Target | { targets: Target[] }),
  db: Database,
  runner: Runner,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
  wait: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms)
) {
  const queue = sharedQueue(db, config.author);
  const targets = "targets" in config ? config.targets : [config];
  const repositories = new Map(
    targets.map((target) => [
      target.repo,
      {
        gh: github({ ...config, ...target }, send),
        store: history(db, target.repo),
        profile: target.profile,
      },
    ])
  );
  function repository(repo: unknown) {
    const selected = typeof repo === "string" && repositories.get(repo);
    check(selected, "Invalid repository.");
    return selected;
  }
  // Requeue only the replies this job still held.
  const giveBack = db.transaction(({ job }: RecordData) => {
    const freed = repository(job.repo).store.release(job.id);
    for (const r of job.replies)
      if (freed.includes(r.reply)) queue.mark(job.repo, job.pr, r, "queued");
  });
  const active = new Set<Promise<void>>();
  async function run(record: RecordData) {
    const j = record.job;
    const { gh, store, profile } = repository(j.repo);
    function checkpoint(stage: string) {
      j.stage = stage;
      store.save(record);
    }
    async function latest(pushed: boolean) {
      let current = await gh.pull(j.pr);
      // GitHub can briefly serve the old PR head after accepting a Git push.
      // Only re-read that exact predecessor, never retry the write.
      if (pushed) {
        for (const delay of [250, 500, 1000, 2000]) {
          if (current.branch !== record.branch || current.head !== j.head)
            break;
          await wait(delay);
          current = await gh.pull(j.pr);
        }
      }
      return current;
    }
    // A saved tip only proves that a push was attempted. The branch decides
    // whether to finish that fix, prepare a new one or give the replies back.
    async function landed() {
      if (!j.tip) return false;
      const current = await latest(j.tip !== j.head);
      const sameBranch = current.branch === record.branch;
      if (sameBranch && current.head === j.tip) return true;
      const moved =
        "PR moved after this group finished its fix. Its replies will not be sent again. Check the branch.";
      check(!hasLanded(record), moved);
      if (sameBranch && current.head === j.head) return false;
      // An unreadable or incomplete list stops here, with the claims kept.
      check(!hasLanded(record, await gh.commitList(j.pr, current)), moved);
      throw new Moved(
        "PR moved after this fix was prepared. Check the branch, then submit the queued comments again."
      );
    }
    async function verify(expected: string, justPushed = false) {
      const current = await latest(justPushed);
      check(
        current.branch === record.branch && current.head === expected,
        "PR moved. Check the branch before submitting again."
      );
    }
    async function publish(role: Role, run: Run<Provider>, text: string) {
      const { provider } = run;
      check(
        text.trim() && text.length < 60000,
        "Agent output is empty or too large."
      );
      const roots = rootsOf(j.replies);
      const published = j.comments.filter(
        (c) => (c.role ?? (c.provider === "Claude" ? "review" : "fix")) === role
      ).length;
      for (const root of roots.slice(published)) {
        const body = `**${provider} · ${role === "fix" ? "Fix" : "Review"}**\n\n${text}\n\n<!-- pulldash ${j.id} ${root} ${role} ${provider} -->`;
        let comment: Comment | undefined;
        if (record.pending) {
          check(
            record.pending.root === root && record.pending.body === body,
            "Publication record changed."
          );
          const matches = (await gh.comments(j.pr)).filter(
            (c) =>
              c.body === body &&
              c.user.login === config.author &&
              c.in_reply_to_id === root
          );
          check(
            matches.length === 1,
            "Uncertain reply. Inspect the thread before continuing."
          );
          comment = matches[0];
        } else {
          record.pending = { root, body };
          checkpoint("Publishing " + provider + " " + role);
          comment = await gh.reply(j.pr, root, body);
        }
        check(
          positive(comment.id) &&
            comment.user.login === config.author &&
            comment.in_reply_to_id === root &&
            comment.body === body,
          "Could not verify published reply."
        );
        j.comments.push({ id: comment.id, provider, role });
        delete record.pending;
        store.save(record);
      }
    }
    let preparing = false;
    try {
      if (!(await landed())) {
        preparing = true;
        j.startedAt ??= new Date().toISOString();
        checkpoint("Preparing fix");
        await verify(j.head);
        const result = await runner.prepare(
          j.repo,
          record.branch,
          j.head,
          j.baseline,
          record.context,
          profile
        );
        try {
          check(
            (result.run.provider === "Codex" ||
              result.run.provider === "agy") &&
              result.run.runId &&
              result.run.threadId &&
              sha(result.tip) &&
              result.patch.length <= 500000 &&
              result.summary.trim() &&
              result.summary.length < 58000,
            "Invalid or oversized agent result."
          );
          await verify(j.head);
          j.fixRun = result.run;
          if (j.tip) record.attempts = [...(record.attempts ?? []), j.tip];
          j.tip = result.tip;
          j.patch = result.patch;
          record.summary = result.summary;
          checkpoint("Checking push");
          if (j.tip !== j.head) {
            await result.push();
            record.pushed = true;
            store.save(record);
          }
        } finally {
          await result.dispose?.();
        }
      }
      check(
        j.tip && record.summary && j.fixRun,
        "Interrupted before push. Inspect and start a new group."
      );
      await verify(j.tip, preparing && j.tip !== j.head);
      preparing = false;
      if (j.tip !== j.head) {
        j.confirmedPush = j.tip;
        store.save(record);
      }
      const link =
        j.tip !== j.head
          ? "Fixed in [" +
            j.tip.slice(0, 8) +
            "](https://github.com/" +
            j.repo +
            "/commit/" +
            j.tip +
            ").\n\n"
          : "";
      await publish("fix", j.fixRun, link + record.summary);
      if (j.patch) {
        if (!record.findings) {
          checkpoint("Reviewing changes");
          const review = await runner.review(record.reviewContext, j.patch);
          check(
            (review.run.provider === "Claude" ||
              review.run.provider === "agy") &&
              review.run.threadId !== j.fixRun.threadId &&
              review.run.runId &&
              review.run.threadId,
            "Unverified review."
          );
          j.reviewRun = review.run;
          record.findings = review.text;
          store.save(record);
        }
        await verify(j.tip);
        check(j.reviewRun, "Missing review attribution.");
        await publish("review", j.reviewRun, record.findings);
      }
      j.completedAt = new Date().toISOString();
      j.status = "done";
      checkpoint("Complete");
    } catch (error) {
      if (error instanceof ProviderPaused) {
        j.status = "paused";
        j.stage = error.provider + (preparing ? " fix" : " review");
        j.pauseId = crypto.randomUUID();
        j.error = error.message;
        store.save(record);
        return;
      }
      j.status = "failed";
      // Without a tip nothing was pushed. Keep the tip and claims whenever a
      // push could still have landed, so only one job can act on a comment.
      j.retryable = !!j.tip && !(error instanceof Moved);
      j.error =
        error instanceof Problem || error instanceof CheckFailed
          ? error.message
          : "Stopped during " +
            j.stage +
            ". Inspect the PR and worker configuration.";
      db.transaction(() => {
        store.save(record);
        if (!j.retryable) giveBack(record);
      })();
    }
  }
  function launch(record: RecordData) {
    const task = run(record).finally(() => active.delete(task));
    active.add(task);
  }
  for (const [repo, { store }] of repositories) {
    // Earlier versions kept the replies of groups that failed before any push.
    for (const record of store.stopped())
      if (record.job.status === "failed" && !record.job.tip) giveBack(record);
    for (const record of store.active()) {
      check(record.job.repo === repo, "Inconsistent stored repository.");
      launch(record);
    }
  }
  const app = new Hono();
  app.onError((err, c) =>
    err instanceof Problem
      ? c.json({ error: err.message }, 409)
      : c.json({ error: "Agent service unavailable." }, 503)
  );
  app.get("/enabled", (c) =>
    c.json({ enabled: repositories.has(c.req.query("repo") ?? "") })
  );
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const origin =
      c.req.header("Origin") ??
      (c.req.method === "GET"
        ? URL.parse(c.req.header("Referer") ?? "")?.origin
        : null);
    const supplied = Buffer.from(c.req.header("X-Pulldash-Key") ?? "");
    const expected = Buffer.from(config.key);
    if (
      origin !== config.origin ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return c.json(
        { error: "Unlock the agent worker on its configured origin." },
        403
      );
    return next();
  });
  app.get("/status", (c) => {
    const pr = Number(c.req.query("pr"));
    check(positive(pr), "Invalid PR.");
    const { store } = repository(c.req.query("repo"));
    const { revision, replies } = queue.read(c.req.query("repo")!, pr);
    return c.json({
      jobs: store.recent(pr, c.req.query("summary") === "1"),
      queue: { revision, replies },
    });
  });
  app.get("/preflight", async (c) => {
    const pr = Number(c.req.query("pr"));
    check(positive(pr), "Invalid PR.");
    const { store, gh } = repository(c.req.query("repo"));
    const { head, commits, suggested } = await gh.inspect(
      pr,
      (c.req.query("roots") ?? "").split(",").map(Number)
    );
    return c.json({ head, commits, suggested, baseline: store.baseline(pr) });
  });
  app.post(
    "/jobs",
    bodyLimit({
      maxSize: 16384,
      onError: (c) => c.json({ error: "Group too large." }, 413),
    }),
    async (c) => {
      check(
        c.req.header("Content-Type")?.split(";")[0] === "application/json",
        "Expected JSON."
      );
      const input = await c.req
        .json<RequestData & { pauseId?: string }>()
        .catch(() => null);
      check(input, "Missing group.");
      const result = await submit(input);
      return c.json(result.job, result.created ? 202 : 200);
    }
  );
  async function submit(
    input: RequestData & { pauseId?: string; revision?: number },
    guard?: { principal: string; preview: string }
  ) {
    const { pr, repo, head, baseline } = input;
    check(positive(pr), "Invalid PR.");
    const { store, gh } = repository(repo);
    check(
      sha(head) &&
        sha(baseline) &&
        Array.isArray(input.replies) &&
        input.replies.length > 0 &&
        input.replies.length <= 30,
      "Invalid group."
    );
    const replies = input.replies
      .map((r) => {
        check(positive(r?.root) && positive(r?.reply), "Invalid reply.");
        return { root: r.root, reply: r.reply };
      })
      .sort((a, b) => a.reply - b.reply);
    const data = { repo, pr, head, baseline, replies };
    const prior = store.previous(data);
    if (prior) {
      check(!guard, "Already submitted.");
      // Ordinary submission retries must never wake a paused provider.
      const paused = prior.job.status === "paused";
      if (input.pauseId !== undefined) {
        check(
          paused && input.pauseId === prior.job.pauseId,
          "This pause has already been handled."
        );
      }
      if (
        (paused && input.pauseId) ||
        (prior.job.status === "failed" && prior.job.retryable)
      ) {
        check(
          store.recent(pr, true)[0]?.id === prior.job.id,
          "A newer group superseded this attempt."
        );
        prior.job.status = "running";
        if (paused)
          prior.job.stage = prior.job.stage.includes(" review")
            ? "Reviewing changes"
            : "Preparing fix";
        delete prior.job.pauseId;
        delete prior.job.retryable;
        delete prior.job.error;
        store.save(prior);
        launch(prior);
      }
      return { job: prior.job, created: false };
    }
    check(input.pauseId === undefined, "Unknown paused group.");
    const stopped = store.stopped().map((r) => JSON.stringify(r));
    const info = await gh.inspect(pr, rootsOf(replies));
    check(
      head === info.head &&
        info.commits.includes(baseline) &&
        baseline === (store.baseline(pr) ?? baseline),
      "Head or baseline changed. Reload the review."
    );
    for (const r of replies) {
      const reply = info.threads
        .find((t) => t.first.id === r.root)
        ?.replies.find((c) => c.id === r.reply);
      check(
        reply?.user.login === config.author,
        "Reply author or thread does not match."
      );
    }
    const context = JSON.stringify(
      info.threads.map(({ first, replies: thread }) => ({
        root: first.id,
        path: first.path,
        hunk: first.diff_hunk,
        finding: first.body,
        replies: thread.map((c) => ({
          author: c.user.login,
          body: c.body,
          selected: replies.some((r) => r.reply === c.id),
        })),
      }))
    );
    check(context.length <= 100000, "Selected threads too large.");
    const job: Job = {
      ...data,
      id: crypto.randomUUID(),
      acceptedAt: new Date().toISOString(),
      stage: "Preparing fix",
      status: "running",
      comments: [],
    };
    // Only the incremental patch supplies code to the reviewer, never the old hunk.
    const reviewContext = JSON.stringify(
      info.threads.map(({ first, replies: thread }) => ({
        path: first.path,
        finding: first.body,
        requests: thread
          .filter((c) => replies.some((r) => r.reply === c.id))
          .map((c) => c.body),
      }))
    );
    const record = { job, branch: info.branch, context, reviewContext };
    const concurrent = store.previous(data);
    if (concurrent) return { job: concurrent.job, created: false };
    if (guard)
      check(
        signature(data, info.threads, guard.principal) === guard.preview,
        "Preview changed. Run dry-run again."
      );
    if (input.revision !== undefined)
      check(
        input.revision === queue.read(repo, pr).revision,
        "Queue changed. Reload."
      );
    try {
      db.transaction(() => {
        store.insert(record);
        for (const r of replies) queue.mark(repo, pr, r, "submitted");
        for (const older of store.stopped()) {
          // The commit list predates any attempt made since it was read.
          if (older.job.pr !== pr || !stopped.includes(JSON.stringify(older)))
            continue;
          if (!hasLanded(older, info.commits)) {
            older.job.status = "failed";
            older.job.retryable = false;
            older.job.error =
              "A newer group replaced this one. Its replies are back in the queue.";
            delete older.job.pauseId;
            giveBack(older);
          }
          store.save(older);
        }
      })();
    } catch {
      throw new Problem("PR busy or reply already submitted. Refresh status.");
    }
    launch(record);
    return { job, created: true };
  }
  function signature(data: RequestData, threads: unknown, principal: string) {
    const revision = queue.read(data.repo, data.pr).revision;
    return (
      data.baseline +
      "." +
      createHmac("sha256", config.key)
        .update(JSON.stringify([principal, revision, data, threads]))
        .digest("hex")
    );
  }
  function selection(repo: string, pr: number) {
    const { revision, replies } = queue.read(repo, pr);
    return { revision, replies: replies.sort((a, b) => a.reply - b.reply) };
  }
  // Returned replies can take the queue past one group. The rest stay queued.
  function batch(repo: string, pr: number) {
    const { revision, replies } = selection(repo, pr);
    return { revision, replies: replies.slice(0, 30) };
  }
  async function preview(
    repo: string,
    pr: number,
    principal: string,
    base?: string
  ) {
    const { gh, store } = repository(repo);
    const { replies, revision } = batch(repo, pr);
    const info = await gh.inspect(pr, rootsOf(replies));
    const baseline =
      store.baseline(pr) ?? base ?? info.suggested ?? info.commits[0];
    check(
      info.commits.includes(baseline) &&
        queue.read(repo, pr).revision === revision,
      "Invalid baseline or changed queue."
    );
    const data = { repo, pr, head: info.head, baseline, replies };
    const selected = replies.map((r) => {
      const thread = info.threads.find((t) => t.first.id === r.root);
      const comment = thread?.replies.find((c) => c.id === r.reply);
      check(comment?.user.login === config.author, "Reply missing or changed.");
      return { ...r, body: comment.body, path: thread?.first.path };
    });
    return {
      ...data,
      replies: selected,
      preview: signature(data, info.threads, principal),
    };
  }
  async function change(
    repo: string,
    pr: number,
    reply: number,
    remove: boolean,
    head?: string,
    revision?: number
  ) {
    check(positive(pr) && positive(reply), "Invalid reply.");
    const { gh } = repository(repo);
    const initial = queue.read(repo, pr);
    let item = initial.replies.find((r) => r.reply === reply);
    if (!remove) {
      const comment = (await gh.comments(pr)).find((c) => c.id === reply);
      check(
        comment?.user.login === config.author &&
          positive(comment.in_reply_to_id),
        "Expected your published reply."
      );
      item = { root: comment.in_reply_to_id, reply };
    }
    const current = await gh.pull(pr);
    check(!head || head === current.head, "Head changed.");
    check(item, "Reply is not queued.");
    check(
      (revision ?? initial.revision) === queue.read(repo, pr).revision,
      "Queue changed. Refresh."
    );
    if (!remove) {
      check(
        !db
          .query("SELECT 1 FROM claims WHERE repo=? AND reply=?")
          .get(repo, reply),
        "Already submitted."
      );
      check(initial.replies.length < 30, "Queue full.");
    }
    queue.mark(repo, pr, item, remove ? "removed" : "queued");
    return selection(repo, pr);
  }
  app.post("/queue", bodyLimit({ maxSize: 2048 }), async (c) => {
    const { repo, pr, reply, remove, revision } = await c.req.json();
    check(
      typeof remove === "boolean" && Number.isSafeInteger(revision),
      "Invalid queue change."
    );
    return c.json(await change(repo, pr, reply, remove, undefined, revision));
  });
  async function start(
    repo: string,
    pr: number,
    principal: string,
    head: string,
    preview: string
  ) {
    const baseline = preview.split(".")[0];
    const { replies } = batch(repo, pr);
    return (
      await submit(
        { repo, pr, head, baseline, replies },
        { principal, preview }
      )
    ).job.id;
  }
  async function restart(
    repo: string,
    pr: number,
    id: string,
    head: string,
    pauseId?: string
  ) {
    const { gh, store } = repository(repo);
    check((await gh.pull(pr)).head === head, "Head changed.");
    const job = store.recent(pr, true)[0];
    check(
      job?.id === id &&
        (pauseId
          ? job.status === "paused" && job.pauseId === pauseId
          : job.status === "failed" && job.retryable),
      "Cannot restart this job."
    );
    return (await submit({ ...job, pauseId })).job.id;
  }
  app.all("*", (c) => c.json({ error: "Unknown agent endpoint." }, 404));
  return {
    app,
    service: {
      db,
      author: config.author,
      repos: [...repositories.keys()],
      selection,
      change,
      preview,
      start,
      restart,
      verify: async (repo: string, pr: number) =>
        (await repository(repo).gh.pull(pr)).head,
      states: (repo: string, pr: number) => queue.read(repo, pr).states,
      jobs: (repo: string, pr: number) =>
        repository(repo)
          .store.recent(pr, true, true)
          .map(
            ({
              id,
              head,
              baseline,
              replies,
              status,
              stage,
              pauseId,
              error,
              retryable,
              comments,
              acceptedAt,
              startedAt,
              confirmedPush,
              completedAt,
              fixRun,
              reviewRun,
            }) => ({
              id,
              head,
              baseline,
              replies,
              status,
              stage,
              pauseId,
              error,
              retryable,
              comments,
              acceptedAt,
              startedAt,
              confirmedPush,
              completedAt,
              fixProvider: fixRun?.provider,
              reviewProvider: reviewRun?.provider,
            })
          ),
    },
    settle: () => Promise.all([...active]),
  };
}

const allowed = new Set([
  "starkedev/stayble",
  "starkedev/relay",
  "starkedev/.loom",
  "starkedev/pulldash",
  "starkedev/sharedle",
]);

export function parseRepositories(value: unknown): Target[] {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length,
    "Expected a nonempty repository map."
  );
  return Object.entries(value).map(([repo, profile]) => {
    check(allowed.has(repo), "Repository is outside the agent allowlist.");
    check(
      profile &&
        typeof profile.image === "string" &&
        /^[0-9a-f]{64}$/.test(profile.image) &&
        typeof profile.command === "string" &&
        profile.command.trim() &&
        !profile.command.includes("\0"),
      "Missing or invalid pinned test image or command for " + repo
    );
    return {
      repo,
      prefix: "",
      profile: { image: profile.image, command: profile.command },
    };
  });
}

export type WorkerService = ReturnType<typeof createWorker>["service"];
export function agentRoutes(
  env: NodeJS.ProcessEnv = process.env,
  register?: (service: WorkerService) => void
) {
  const file = env.PULLDASH_AGENT_REPOS_FILE;
  if (file === undefined && !env.PULLDASH_AGENT_REPO)
    return new Hono()
      .get("/enabled", (c) => c.json({ enabled: false }))
      .all("*", (c) => c.json({ error: "Agent disabled." }, 404));
  function setting(name: string) {
    const value = env["PULLDASH_AGENT_" + name];
    check(value, "Missing agent setting " + name);
    return value;
  }
  let targets: Target[];
  if (file !== undefined) {
    check(
      isAbsolute(file) && !env.PULLDASH_AGENT_REPO,
      "Use only an absolute repository file or a single repository."
    );
    targets = parseRepositories(JSON.parse(readFileSync(file, "utf8")));
  } else {
    const repo = setting("REPO");
    const prefix = setting("BRANCH_PREFIX");
    check(
      /^[\w-]+\/[\w.-]+$/.test(repo) && prefix.endsWith("/"),
      "Invalid repository or branch prefix."
    );
    targets = [{ repo, prefix }];
  }
  const config = {
    targets,
    author: setting("AUTHOR"),
    origin: setting("ORIGIN"),
    key: setting("KEY"),
    token: setting("GITHUB_TOKEN"),
  };
  check(
    config.key.length >= 32 &&
      config.origin.startsWith("https://") &&
      new URL(config.origin).origin === config.origin,
    "Invalid agent settings."
  );
  const db = new Database(setting("DB"), { create: true });
  const worker = createWorker(config, db, {
    prepare: async (...args) => (await import("./runner")).prepare(...args),
    review: async (...args) => (await import("./runner")).review(...args),
  });
  register?.(worker.service);
  return worker.app;
}
