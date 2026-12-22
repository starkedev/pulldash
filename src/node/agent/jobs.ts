import { agentHeading } from "../pull/github";
import { published } from "../pull/published";
import { sharedQueue } from "../pull/queue";
import { ProviderPaused, type Run } from "./t3";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type Recording, type TestProfile, CheckFailed } from "./runner";
import { Database } from "bun:sqlite";
import { createHmac, randomBytes } from "node:crypto";
import { accessVerifier } from "./access";
import { Hono, type HonoRequest } from "hono";
import { bodyLimit } from "hono/body-limit";

type Config = {
  author: string;
  origin: string;
  verify: (token: string) => Promise<boolean>;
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
    recording?: Recording;
    patch: string;
    baseline: string;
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
  result?: string;
  recordingError?: string;
  recorded?: boolean;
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
  direct?: { privateResponse: boolean };
  // Sent from the CLI queue. Its replies show there again once released.
  queued?: boolean;
  pending?: { root: number; body: string };
};
type Comment = {
  id: number;
  user: { login: string };
  body: string;
  pull_request_review_id?: number;
  in_reply_to_id?: number;
  original_commit_id: string;
  path: string;
  diff_hunk: string;
};
class Problem extends Error {}
class GitHubRejected extends Problem {}
class Ineligible extends Problem {}
class Lost extends Problem {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Problem(message);
}
function positive(n: unknown): n is number {
  return Number.isSafeInteger(n) && Number(n) > 0;
}
function sha(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}
const preparing = "Preparing fix";
const pushing = "Checking push";
const pushed = "Confirming push";
// The tip is saved before the push, and "pushed" only once the push succeeds. In
// the earlier stages only GitHub can say whether the tip landed.
function unconfirmed(job: Job) {
  return !!job.tip && (job.stage === preparing || job.stage === pushing);
}
function forget(record: RecordData) {
  delete record.job.tip;
  delete record.job.patch;
  delete record.job.fixRun;
  delete record.job.recorded;
  delete record.job.recordingError;
  delete record.summary;
}
// A group that needed no edits and has not posted its answer.
function unanswered({ job, pending }: RecordData) {
  return !!job.tip && job.tip === job.head && !job.comments.length && !pending;
}
// GitHub numbers issue comments, review comments and reviews independently, so
// each kind claims its own range: negative, positive and below -(2 ** 52).
const reviewClaim = (id: number) => -(2 ** 52 + id);
function rootsOf(replies: Reply[]) {
  return [...new Set(replies.map((r) => r.root).filter(positive))];
}

async function readJSON(response: Response) {
  if (
    response.status >= 400 &&
    response.status < 500 &&
    response.status !== 408
  )
    throw new GitHubRejected(
      "GitHub rejected the request. Check permissions and rate limits."
    );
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
  function call(path: string, body?: string) {
    return send("https://api.github.com/repos/" + config.repo + path, {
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
    });
  }
  async function request<T>(
    path: string,
    body?: string,
    issues = false
  ): Promise<T> {
    return readJSON(await call((issues ? "/issues/" : "/pulls/") + path, body));
  }
  async function list<T>(
    pr: number,
    kind: "comments" | "commits" | "reviews",
    issues = false
  ) {
    const items: T[] = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await request<T[]>(
        pr + "/" + kind + "?per_page=100&page=" + page,
        undefined,
        issues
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
    const eligible =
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
      sha(h.sha);
    if (!eligible)
      throw new Ineligible("Only open, trusted feature branches are eligible.");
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
  async function inspect(pr: number, roots: number[]) {
    check(
      roots.length > 0 && roots.length <= 30 && roots.every(positive),
      "Select 1–30 threads."
    );
    const info = await pull(pr);
    const commits = (await list<{ sha: string }>(pr, "commits")).map(
      (c) => c.sha
    );
    check(
      commits.length === info.count &&
        commits.every(sha) &&
        commits.at(-1) === info.head,
      "Incomplete or changed commit history."
    );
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
    // A prepared commit reaches GitHub only through its push, and stays there
    // after a rebase. Throws when GitHub gives no definite answer.
    async landed(tip: string) {
      const response = await call("/commits/" + tip);
      await response.body?.cancel();
      if (response.status === 404 || response.status === 422) return false;
      check(
        response.ok,
        "Could not tell whether the fix reached GitHub. Resume to check it again."
      );
      return true;
    },
    async inbox(pr: number) {
      const info = await pull(pr);
      const [inline, general, reviews] = await Promise.all([
        list<Comment>(pr, "comments"),
        list<Comment>(pr, "comments", true),
        list<
          Pick<Comment, "id" | "user"> & { body: string | null; state: string }
        >(pr, "reviews"),
      ]);
      const automated =
        /^\*\*(Claude|Codex|agy) · (Review|Fix)\*\*|<!-- pulldash /i;
      const generated = (body: string | null) =>
        automated.test(body ?? "") || !!body?.startsWith(agentHeading);
      const excluded = new Set(
        reviews
          .filter((r) => r.state === "PENDING" || generated(r.body))
          .map((r) => r.id)
      );
      const mine = (
        c: Pick<Comment, "id" | "user"> & { body: string | null }
      ) =>
        c.user?.login === config.author && positive(c.id) && !generated(c.body);
      const items = [
        ...general
          .filter(mine)
          .map((c) => ({ root: 0, reply: -c.id, body: c.body })),
        ...reviews
          .filter((r) => mine(r) && !excluded.has(r.id) && r.body?.trim())
          .map((r) => ({
            root: 0,
            reply: reviewClaim(r.id),
            body: r.body ?? "",
          })),
        ...inline
          .filter(
            (c) => mine(c) && !excluded.has(c.pull_request_review_id ?? 0)
          )
          .map((c) => {
            const root = c.in_reply_to_id ?? c.id;
            const first = inline.find((t) => t.id === root);
            check(first, "Missing parent comment.");
            return {
              root,
              reply: c.id,
              body: c.body,
              path: first.path,
              hunk: first.diff_hunk,
              finding: c.in_reply_to_id ? first.body : undefined,
            };
          }),
      ];
      return { ...info, items };
    },
    inspect,
    comments: publishedComments,
    reply: (pr: number, root: number, body: string) =>
      request<Comment>(pr + "/comments/" + root + "/replies", body),
  };
}

// Whether each uncertain tip reached GitHub, or undefined if it could not say.
type Landings = Map<string, boolean | undefined>;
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
  function release(job: string) {
    db.run("DELETE FROM claims WHERE repo=? AND job=?", [repo, job]);
  }
  const stopped = (pr: number) =>
    records(
      `pr=? AND (state='paused' OR state='failed' AND json_extract(data,'$.job.retryable')=1)
       ORDER BY rowid DESC`,
      pr
    );
  const uncertain = (record: RecordData) =>
    unconfirmed(record.job) && !unanswered(record);
  // Only the newest group can resume, so an older one that came to nothing gives
  // its comments back instead of holding them forever.
  function supersede(pr: number, landings: Landings) {
    for (const older of stopped(pr)) {
      const { job } = older;
      const landed = uncertain(older) ? landings.get(job.tip!) : true;
      if (!job.tip || unanswered(older) || landed === false) {
        forget(older);
        job.retryable = false;
        release(job.id);
      } else if (landed && unconfirmed(job)) job.stage = pushed;
      else continue;
      save(older);
    }
  }
  const insert = db.transaction((record: RecordData, landings: Landings) => {
    const j = record.job;
    check(
      !db.query("SELECT 1 FROM jobs WHERE id=?").get(j.id),
      "Duplicate request."
    );
    supersede(j.pr, landings);
    save(record);
    for (const r of j.replies)
      db.run("INSERT INTO claims VALUES(?,?,?)", [repo, r.reply, j.id]);
  });
  return {
    save,
    fail: db.transaction((record: RecordData, reclaimable: boolean) => {
      save(record);
      if (reclaimable) release(record.job.id);
    }),
    insert,
    // Each answer is recorded on insert, so only unknown ones are asked again.
    uncertain: (pr: number) =>
      stopped(pr)
        .filter(uncertain)
        .slice(0, 5)
        .map(({ job }) => job.tip!),
    byId: (pr: number, id: string) => records("pr=? AND id=?", pr, id)[0],
    claimed: (pr: number) =>
      new Set(
        db
          .query<{ reply: number }, [string, number]>(
            "SELECT reply FROM claims JOIN jobs ON jobs.id=claims.job WHERE claims.repo=? AND jobs.pr=?"
          )
          .all(repo, pr)
          .map((row) => row.reply)
      ),
    unsent: (id: number) =>
      !db.query("SELECT 1 FROM claims WHERE repo=? AND reply=?").get(repo, id),
    active: () => records("state='running'"),
    recent: (pr: number, summary = false, all = false) => {
      // Only the newest job has a patch viewer. Older jobs supply comment labels.
      const job = "json_extract(data, '$.job')";
      const compact = `json_remove(${job}, '$.patch')`;
      const projection = summary
        ? compact
        : `CASE WHEN row_number() OVER (ORDER BY rowid DESC) = 1 THEN ${job} ELSE ${compact} END`;
      return db
        .query<{ job: string }, [string, number]>(
          `SELECT ${projection} AS job FROM jobs WHERE repo=? AND pr=? ORDER BY rowid DESC${all ? "" : " LIMIT 20"}`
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
  // Signs dry runs. A restart invalidates them, so the CLI asks for a new one.
  const previewKey = randomBytes(32);
  const targets = "targets" in config ? config.targets : [config];
  db.run(
    "CREATE TABLE IF NOT EXISTS recordings(repo TEXT, pr INTEGER, job TEXT, video BLOB, PRIMARY KEY(repo,pr))"
  );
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
  // Asked before the insert, so no transaction waits for GitHub.
  async function landings(repo: string, pr: number): Promise<Landings> {
    const { gh, store } = repository(repo);
    return new Map(
      await Promise.all(
        store
          .uncertain(pr)
          .map(
            async (tip) =>
              [tip, await gh.landed(tip).catch(() => undefined)] as const
          )
      )
    );
  }
  // A rebase drops the last reviewed commit from the PR.
  function reviewed(repo: string, pr: number, commits: string[]) {
    const tip = repository(repo).store.baseline(pr);
    return tip && commits.includes(tip) ? tip : null;
  }
  const active = new Set<Promise<void>>();
  async function run(record: RecordData, resuming: boolean) {
    const j = record.job;
    const { gh, store, profile } = repository(j.repo);
    function checkpoint(stage: string) {
      j.stage = stage;
      store.save(record);
    }
    async function read(justPushed: boolean) {
      let current = await gh.pull(j.pr);
      // GitHub can briefly serve the old PR head after accepting a Git push.
      // Only re-read that exact predecessor, never retry the write.
      if (justPushed) {
        for (const delay of [250, 500, 1000, 2000]) {
          if (current.branch !== record.branch || current.head !== j.head)
            break;
          await wait(delay);
          current = await gh.pull(j.pr);
        }
      }
      return current;
    }
    async function verify(expected: string, justPushed = false) {
      const { branch, head } = await read(justPushed);
      if (branch === record.branch && head === expected) return;
      if (unanswered(record) || (unconfirmed(j) && !(await gh.landed(j.tip!))))
        throw new Lost(
          "PR moved before this group finished. Check the branch, then send the comments again."
        );
      if (unconfirmed(j)) checkpoint(pushed);
      check(
        j.stage !== pushed ||
          branch !== record.branch ||
          (head !== j.head && head !== j.tip),
        "GitHub is still updating the branch. Resume to check it again."
      );
      throw new Problem("PR moved. Check the branch before submitting again.");
    }
    async function publish(role: Role, run: Run<Provider>, text: string) {
      if (record.direct?.privateResponse) return;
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
          try {
            comment = await gh.reply(j.pr, root, body);
          } catch (error) {
            // Only a definite refusal is safe to retry. A timeout or server
            // failure may have happened after GitHub saved the reply.
            if (error instanceof GitHubRejected) delete record.pending;
            throw error;
          }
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
    try {
      let fresh = !resuming;
      if (resuming && unconfirmed(j) && j.tip !== j.head) {
        // Still at the original head: if the push never landed, make the fix
        // again. The runner's own fetch and push lease reject a moved branch.
        const { branch, head } = await read(true);
        if (branch === record.branch && head === j.head) {
          fresh = !(await gh.landed(j.tip!));
          checkpoint(fresh ? preparing : pushed);
        }
      }
      if (fresh) {
        j.startedAt ??= new Date().toISOString();
        store.save(record);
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
              sha(result.baseline) &&
              result.patch.length <= 500000 &&
              result.summary.trim() &&
              result.summary.length < 58000,
            "Invalid or oversized agent result."
          );
          await verify(j.head);
          j.fixRun = result.run;
          j.tip = result.tip;
          j.patch = result.patch;
          j.baseline = result.baseline;
          record.summary = result.summary;
          delete j.recordingError;
          delete j.recorded;
          if (result.recording) {
            if ("error" in result.recording)
              j.recordingError = result.recording.error;
            else {
              db.run("INSERT OR REPLACE INTO recordings VALUES (?,?,?,?)", [
                j.repo,
                j.pr,
                j.id,
                result.recording.video,
              ]);
              j.recorded = true;
            }
          }
          checkpoint(pushing);
          if (j.tip !== j.head) {
            await result.push();
            checkpoint(pushed);
          }
        } finally {
          await result.dispose?.();
        }
      }
      check(
        j.tip && record.summary && j.fixRun,
        "Interrupted before push. Inspect and start a new group."
      );
      await verify(j.tip, j.stage === pushed);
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
      if (record.direct?.privateResponse || !rootsOf(j.replies).length)
        j.result = [record.summary, record.findings]
          .filter(Boolean)
          .join("\n\n");
      j.completedAt = new Date().toISOString();
      j.status = "done";
      checkpoint("Complete");
    } catch (error) {
      // Stopped while making a fix again, or found that nothing came of it.
      if (
        error instanceof Lost ||
        (unconfirmed(j) &&
          (error instanceof ProviderPaused || error instanceof CheckFailed))
      )
        forget(record);
      if (error instanceof ProviderPaused) {
        j.status = "paused";
        j.stage = error.provider + (j.tip ? " review" : " fix");
        j.pauseId = crypto.randomUUID();
        j.error = error.message;
        store.save(record);
        return;
      }
      j.status = "failed";
      j.retryable = !!j.tip;
      j.error =
        error instanceof Problem || error instanceof CheckFailed
          ? error.message
          : "Stopped during " +
            j.stage +
            ". Inspect the PR and worker configuration.";
      // Without a tip nothing was pushed, so a fresh submission may reclaim the
      // inputs. Older grouped jobs keep them unless their work was lost.
      store.fail(
        record,
        !j.tip && (!!record.direct || !!record.queued || error instanceof Lost)
      );
    }
  }
  function launch(record: RecordData, resuming = false) {
    const task = run(record, resuming).finally(() => active.delete(task));
    active.add(task);
  }
  for (const [repo, { store }] of repositories) {
    for (const record of store.active()) {
      check(record.job.repo === repo, "Inconsistent stored repository.");
      launch(record, true);
    }
  }
  const app = new Hono();
  app.onError((err, c) =>
    err instanceof Problem
      ? c.json({ error: err.message }, 409)
      : c.json({ error: "Agent service unavailable." }, 503)
  );
  async function authorized(req: HonoRequest) {
    const origin =
      req.header("Origin") ??
      (req.method === "GET"
        ? URL.parse(req.header("Referer") ?? "")?.origin
        : null);
    const token = req.header("Cf-Access-Jwt-Assertion");
    return origin === config.origin && !!token && config.verify(token);
  }
  app.get("/enabled", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({
      enabled:
        repositories.has(c.req.query("repo") ?? "") &&
        (await authorized(c.req)),
    });
  });
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!(await authorized(c.req)))
      return c.json(
        { error: "Sign in with your Cloudflare Access account." },
        403
      );
    return next();
  });
  app.get("/recording", (c) => {
    const { repo, pr, id } = c.req.query();
    repository(repo);
    check(positive(Number(pr)) && id, "Invalid recording request.");
    const row = db
      .query<
        { video: Uint8Array },
        [string, number, string]
      >("SELECT video FROM recordings WHERE repo=? AND pr=? AND job=?")
      .get(repo, Number(pr), id);
    if (!row) return c.notFound();
    return new Response(row.video as BodyInit, {
      headers: {
        "Content-Type": "video/webm",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cache-Control": "no-store",
      },
    });
  });
  app.get("/status", (c) => {
    const pr = Number(c.req.query("pr"));
    check(positive(pr), "Invalid PR.");
    const { store } = repository(c.req.query("repo"));
    return c.json({ jobs: store.recent(pr, c.req.query("summary") === "1") });
  });
  function resumeJob(
    store: ReturnType<typeof history>,
    prior: RecordData,
    pr: number,
    pauseId?: string
  ) {
    // Ordinary submission retries must never wake a paused provider.
    const paused = prior.job.status === "paused";
    if (pauseId !== undefined) {
      check(
        paused && pauseId === prior.job.pauseId,
        "This pause has already been handled."
      );
    }
    if (
      (paused && pauseId) ||
      (prior.job.status === "failed" && prior.job.retryable)
    ) {
      check(
        store.recent(pr, true)[0]?.id === prior.job.id,
        "A newer group superseded this attempt."
      );
      const retryCodex = paused && !prior.job.tip;
      prior.job.status = "running";
      if (paused)
        prior.job.stage = retryCodex ? preparing : "Reviewing changes";
      delete prior.job.pauseId;
      delete prior.job.retryable;
      delete prior.job.error;
      store.save(prior);
      launch(prior, !retryCodex);
    }
  }
  app.post("/resume", bodyLimit({ maxSize: 2048 }), async (c) => {
    check(
      c.req.header("Content-Type")?.split(";")[0] === "application/json",
      "Expected JSON."
    );
    const input = await c.req.json().catch(() => null);
    check(
      input && positive(input.pr) && typeof input.id === "string",
      "Invalid request."
    );
    const { store } = repository(input.repo);
    const prior = store.byId(input.pr, input.id);
    check(prior, "Unknown job.");
    resumeJob(store, prior, input.pr, input.pauseId);
    return c.json(prior.job);
  });
  app.get("/inbox", async (c) => {
    const pr = Number(c.req.query("pr"));
    check(positive(pr), "Invalid PR.");
    const { gh, store } = repository(c.req.query("repo"));
    const found = await gh.inbox(pr).catch((error) => {
      if (error instanceof Ineligible) return null;
      throw error;
    });
    // Tabs opened before "eligible" existed still read head and ids.
    if (!found) return c.json({ eligible: false, head: "", ids: [] });
    const { items, head } = found;
    return c.json({
      head,
      ids: items.map((i) => i.reply).filter(store.unsent),
    });
  });
  type Submission = {
    repo: string;
    pr: number;
    id: string;
    head?: unknown;
    message?: unknown;
    ids?: unknown;
  };
  const accepting = new Map<string, ReturnType<typeof accept>>();
  async function accept(
    input: Submission
  ): Promise<{ job: Job; created?: boolean }> {
    const { repo, pr, id, message, ids } = input;
    const { store, gh } = repository(repo);
    const prior = store.byId(pr, id);
    if (prior) return { job: prior.job };
    check(
      typeof message === "string" &&
        message.length <= 8000 &&
        Array.isArray(ids) &&
        ids.length <= 1000,
      "Invalid instructions."
    );
    const [{ items, head, branch }, landed] = await Promise.all([
      gh.inbox(pr),
      landings(repo, pr),
    ]);
    const selected = items.filter((i) => store.unsent(i.reply));
    check(
      head === input.head &&
        JSON.stringify(selected.map((i) => i.reply)) === JSON.stringify(ids),
      "PR changed. Check the updated comments and send again."
    );
    check(selected.length || message.trim(), "Nothing to send.");
    const context = JSON.stringify({
      instructions: message,
      comments: selected.map((i) => ({ ...i, selected: true })),
    });
    check(context.length <= 60000, "Comments are too large for one request.");
    const job: Job = {
      repo,
      pr,
      id,
      head,
      baseline: store.baseline(pr) ?? head,
      replies: selected.map(({ root, reply }) => ({ root, reply })),
      acceptedAt: new Date().toISOString(),
      status: "running",
      stage: preparing,
      comments: [],
    };
    const record = {
      job,
      branch,
      context,
      direct: { privateResponse: !!message.trim() },
      reviewContext: JSON.stringify({
        instructions: message,
        comments: selected.map((i) => ({
          request: i.body,
          path: "path" in i ? i.path : undefined,
        })),
      }),
    };
    try {
      store.insert(record, landed);
    } catch {
      throw new Problem("PR busy or comments already sent. Refresh status.");
    }
    launch(record);
    return { job, created: true };
  }
  app.post("/send", bodyLimit({ maxSize: 32768 }), async (c) => {
    check(
      c.req.header("Content-Type")?.split(";")[0] === "application/json",
      "Expected JSON."
    );
    const input = await c.req.json().catch(() => null);
    check(
      input &&
        positive(input.pr) &&
        typeof input.id === "string" &&
        /^[a-f0-9-]{36}$/.test(input.id),
      "Invalid request."
    );
    // A retry can arrive while the first request is still being checked. Both get
    // the same answer, so a refusal means that ID was never taken.
    const key = [input.repo, input.pr, input.id].join();
    let answer = accepting.get(key);
    if (!answer) {
      answer = accept(input).finally(() => accepting.delete(key));
      accepting.set(key, answer);
    }
    const { job, created } = await answer;
    return c.json(job, created ? 202 : 200);
  });
  app.get("/preflight", async (c) => {
    const pr = Number(c.req.query("pr"));
    check(positive(pr), "Invalid PR.");
    const repo = c.req.query("repo") ?? "";
    const { head, commits, suggested } = await repository(repo).gh.inspect(
      pr,
      (c.req.query("roots") ?? "").split(",").map(Number)
    );
    return c.json({
      head,
      commits,
      suggested,
      baseline: reviewed(repo, pr, commits),
    });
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
      const { job, created } = await submit(input);
      return c.json(job, created ? 202 : 200);
    }
  );
  async function submit(
    input: RequestData & { pauseId?: string },
    guard?: { principal: string; preview: string }
  ): Promise<{ job: Job; created: boolean }> {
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
      resumeJob(store, prior, pr, input.pauseId);
      return { job: prior.job, created: false };
    }
    check(input.pauseId === undefined, "Unknown paused group.");
    const [info, landed] = await Promise.all([
      gh.inspect(pr, rootsOf(replies)),
      landings(repo, pr),
    ]);
    check(
      head === info.head &&
        info.commits.includes(baseline) &&
        baseline === (reviewed(repo, pr, info.commits) ?? baseline),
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
      stage: preparing,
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
    const record = {
      job,
      branch: info.branch,
      context,
      reviewContext,
      ...(guard && { queued: true }),
    };
    const concurrent = store.previous(data);
    if (concurrent) return { job: concurrent.job, created: false };
    if (guard)
      check(
        signature(data, info.threads, guard.principal) === guard.preview,
        "Preview changed. Run dry-run again."
      );
    try {
      store.insert(record, landed);
    } catch {
      throw new Problem("PR busy or reply already submitted. Refresh status.");
    }
    launch(record);
    return { job, created: true };
  }
  function signature(data: RequestData, threads: unknown, principal: string) {
    const { revision } = queue.read(data.repo, data.pr);
    return (
      data.baseline +
      "." +
      createHmac("sha256", previewKey)
        .update(JSON.stringify([principal, revision, data, threads]))
        .digest("hex")
    );
  }
  // A queued reply stays hidden while any job holds it, whether the CLI or the
  // browser sent it, and shows again if that job gives it back.
  function selection(repo: string, pr: number) {
    const { revision, replies } = queue.read(repo, pr);
    const claimed = repository(repo).store.claimed(pr);
    return {
      revision,
      replies: replies
        .filter((r) => !claimed.has(r.reply))
        .sort((a, b) => a.reply - b.reply),
    };
  }
  // Returned replies can take the queue past one group. The rest stay queued.
  const batch = (repo: string, pr: number) =>
    selection(repo, pr).replies.slice(0, 30);
  async function preview(
    repo: string,
    pr: number,
    principal: string,
    base?: string
  ) {
    const { gh } = repository(repo);
    const replies = batch(repo, pr);
    const info = await gh.inspect(pr, rootsOf(replies));
    const baseline =
      reviewed(repo, pr, info.commits) ??
      base ??
      info.suggested ??
      info.commits[0];
    check(info.commits.includes(baseline), "Invalid baseline.");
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
    head: string
  ) {
    check(positive(pr) && positive(reply), "Invalid reply.");
    const { gh, store } = repository(repo);
    const { revision, replies } = selection(repo, pr);
    let item = replies.find((r) => r.reply === reply);
    if (!remove) {
      const comment = (await gh.comments(pr)).find((c) => c.id === reply);
      check(
        comment?.user.login === config.author &&
          positive(comment.in_reply_to_id),
        "Expected your published reply."
      );
      item = { root: comment.in_reply_to_id, reply };
    }
    check((await gh.pull(pr)).head === head, "Head changed.");
    check(item, "Reply is not queued.");
    check(
      revision === queue.read(repo, pr).revision,
      "Queue changed. Refresh."
    );
    if (!remove) {
      check(store.unsent(reply), "Already submitted.");
      check(replies.length < 30, "Queue full.");
    }
    queue.mark(repo, pr, item, remove ? "removed" : "queued");
    return selection(repo, pr);
  }
  async function start(
    repo: string,
    pr: number,
    principal: string,
    head: string,
    preview: string
  ) {
    const baseline = preview.split(".")[0];
    const replies = batch(repo, pr);
    const { job } = await submit(
      { repo, pr, head, baseline, replies },
      { principal, preview }
    );
    return job.id;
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
    const prior = store.byId(pr, id);
    const job = prior?.job;
    check(
      job &&
        (pauseId
          ? job.status === "paused" && job.pauseId === pauseId
          : job.status === "failed" && job.retryable),
      "Cannot restart this job."
    );
    resumeJob(store, prior, pr, pauseId);
    return id;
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
      states: (repo: string, pr: number) => {
        const { states } = queue.read(repo, pr);
        for (const reply of repository(repo).store.claimed(pr))
          states.set(reply, "submitted");
        return states;
      },
      // Leaves out patches and responses kept private to the browser.
      jobs: (repo: string, pr: number) =>
        repository(repo)
          .store.recent(pr, true, true)
          .map((job) => ({
            id: job.id,
            head: job.head,
            baseline: job.baseline,
            replies: job.replies,
            status: job.status,
            stage: job.stage,
            pauseId: job.pauseId,
            error: job.error,
            retryable: job.retryable,
            comments: job.comments,
            acceptedAt: job.acceptedAt,
            startedAt: job.startedAt,
            confirmedPush: job.confirmedPush,
            completedAt: job.completedAt,
            fixProvider: job.fixRun?.provider,
            reviewProvider: job.reviewRun?.provider,
          })),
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
        !profile.command.includes("\0") &&
        (profile.record === undefined ||
          (typeof profile.record === "string" &&
            profile.record.trim() &&
            !profile.record.includes("\0"))),
      "Missing or invalid pinned test image or command for " + repo
    );
    return {
      repo,
      prefix: "",
      profile: {
        image: profile.image,
        command: profile.command,
        ...(profile.record && { record: profile.record }),
      },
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
    verify: accessVerifier(
      setting("ISSUER"),
      setting("AUDIENCE"),
      setting("EMAILS")
        .split(",")
        .map((email) => email.trim())
    ),
    token: setting("GITHUB_TOKEN"),
  };
  check(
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
