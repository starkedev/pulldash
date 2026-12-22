import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { usePRReviewSelector, usePRReviewStore } from "../contexts/pr-review";
import { useGitHubStore, useCurrentUser } from "../contexts/github";
import { useCanWrite } from "../contexts/auth";

type Reply = { root: number; reply: number };
type Group = {
  revision?: number;
  head: string;
  baseline: string;
  replies: Reply[];
};
type Provider = "Codex" | "Claude" | "agy";
type Job = Group & {
  fixRun?: { provider: Provider };
  reviewRun?: { provider: Provider };
  id: string;
  status: "running" | "paused" | "failed" | "done";
  pauseId?: string;
  stage: string;
  error?: string;
  retryable?: boolean;
  tip?: string;
  patch?: string;
  comments: { id: number; provider: Provider; role?: "fix" | "review" }[];
};
type Range = {
  head: string;
  baseline: string | null;
  commits: string[];
  suggested: string | null;
};
const empty: Group = { head: "", baseline: "", replies: [] };
const button = "rounded border px-2 py-1 hover:bg-muted disabled:opacity-50";

// Only IDs and commit hashes survive a reload. Keep the operator credential in memory.
let unlocked: { user: string; key: string } | undefined;
function load(scope: string): Group {
  try {
    const group = JSON.parse(sessionStorage.getItem(scope) ?? "null");
    if (
      typeof group?.head === "string" &&
      typeof group.baseline === "string" &&
      Array.isArray(group.replies) &&
      group.replies.every(
        (r: Reply) =>
          Number.isSafeInteger(r.root) && Number.isSafeInteger(r.reply)
      )
    )
      return group;
  } catch {}
  return empty;
}

export function reconcileQueue(
  current: Group,
  next: { revision: number; replies: Reply[] }
) {
  return next.revision <= (current.revision ?? -1)
    ? current
    : { ...empty, ...next };
}

export function remaining(group: Group, jobs: Job[]): Group {
  // A failed job that cannot be retried has given its replies back.
  const held = jobs.filter((j) => j.status !== "failed" || j.retryable);
  const sent = new Set(held.flatMap((j) => j.replies.map((r) => r.reply)));
  const replies = group.replies.filter((r) => !sent.has(r.reply));
  return replies.length === group.replies.length
    ? group
    : replies.length
      ? { ...group, replies }
      : empty;
}

// One group holds 30 replies. Any more wait in the queue for the next one.
export function nextBatch(group: Group): Group {
  return { ...group, replies: group.replies.slice(0, 30) };
}

export function withCachedPatches(previous: Job[], summary: Job[]) {
  const patches = new Map(previous.map((j) => [j.id, j.patch]));
  return summary.map((j) => ({ ...j, patch: patches.get(j.id) }));
}

// The focus listener outlives many renders. Compare against the jobs accepted
// last, never the ones its closure captured.
export function createJobLog() {
  let latest: Job[] = [];
  return {
    accept(updated: Job[], summary = false) {
      latest = summary ? withCachedPatches(latest, updated) : updated;
      return latest;
    },
    differs: ([job]: Job[]) =>
      job?.id !== latest[0]?.id || job?.status !== latest[0]?.status,
  };
}

export function agentLabels(jobs: Job[]) {
  const labels = new Map<number, string>();
  for (const { id, provider, role } of jobs.flatMap((j) => j.comments)) {
    const kind =
      role ??
      (provider === "Claude"
        ? "review"
        : provider === "Codex"
          ? "fix"
          : undefined);
    if (kind && !labels.has(id))
      labels.set(id, provider + (kind === "review" ? " · Review" : " · Fix"));
  }
  return labels;
}

async function request<T>(
  path: string,
  key: string,
  body?: unknown
): Promise<T> {
  const response = await fetch("/api/agent/" + path, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: {
      "X-Pulldash-Key": key,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    referrerPolicy: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Agent request failed");
  return result;
}

type Queue = (root: number, reply: number) => void;
type AgentState = {
  labels: Map<number, string>;
  pending: Set<number>;
  queue?: Queue;
};
function createAgentStore() {
  let state: AgentState = { labels: new Map(), pending: new Set() };
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    publish(next: AgentState) {
      state = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
const BarContext = createContext<ReactNode>(null);
// Every comment and thread in the PR reads this store. Selecting from it keeps
// a poll from rendering those whose own label or queue state is unchanged.
const AgentContext = createContext(createAgentStore());
function useAgent<T extends string | Queue | undefined>(
  select: (state: AgentState) => T
) {
  const { subscribe, read } = useContext(AgentContext);
  const snapshot = () => select(read());
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function AgentProvider({
  bar,
  jobs,
  replies,
  queue,
  children,
}: {
  bar: ReactNode;
  jobs: Job[];
  replies: Reply[];
  queue?: Queue;
  children: ReactNode;
}) {
  const [store] = useState(createAgentStore);
  const labels = useMemo(() => agentLabels(jobs), [jobs]);
  const pending = useMemo(() => new Set(replies.map((r) => r.root)), [replies]);
  useLayoutEffect(
    () => store.publish({ labels, pending, queue }),
    [store, labels, pending, queue]
  );
  return (
    <AgentContext.Provider value={store}>
      <BarContext.Provider value={bar}>{children}</BarContext.Provider>
    </AgentContext.Provider>
  );
}

export function ResumeGroup({
  job,
  busy,
  stale,
  onResume,
}: {
  job: Pick<Job, "status" | "retryable" | "pauseId" | "stage">;
  busy: boolean;
  stale: boolean;
  onResume: () => void;
}) {
  const paused = job.status === "paused" && job.pauseId;
  if (!paused && !(job.status === "failed" && job.retryable)) return null;
  // A pushed fix makes the mounted diff stale. The reviewer can still check the
  // saved patch because the server verifies its tip again before resuming.
  // A tip alone is not proof of a push, so read the paused step instead.
  // Older rows say "Claude reviewing changes".
  const reviewing = job.stage.includes(" review");
  return (
    <button
      className={button}
      disabled={busy || (stale && !(paused && reviewing))}
      onClick={onResume}
    >
      {paused ? (reviewing ? "Resume review" : "Retry fix") : "Resume group"}
    </button>
  );
}

export function AgentBar() {
  return useContext(BarContext);
}
export function useAgentLabel(id: number) {
  return useAgent((s) => s.labels.get(id));
}
export function AgentBadge({ id }: { id: number }) {
  const label = useAgentLabel(id);
  return label ? (
    <span className="rounded bg-muted px-1.5 text-xs font-medium">{label}</span>
  ) : null;
}
export function useAgentQueue(root?: number) {
  const queue = useAgent((s) =>
    root && !s.pending.has(root) ? s.queue : undefined
  );
  return root && queue ? (reply: number) => queue(root, reply) : undefined;
}
export function QueueButton({
  disabled,
  onClick,
}: {
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={button + " text-sm"}
      onClick={onClick}
      title="Post your reply on GitHub and queue this thread for the next group"
    >
      Reply and queue
    </button>
  );
}

export function AgentReview({ children }: { children: ReactNode }) {
  const owner = usePRReviewSelector((s) => s.owner);
  const name = usePRReviewSelector((s) => s.repo);
  const pr = usePRReviewSelector((s) => s.pr.number);
  const user = useCurrentUser()?.login;
  const canWrite = useCanWrite();
  const repo = owner + "/" + name;
  const [configured, setConfigured] = useState<string>();
  useEffect(() => {
    if (!canWrite || !user) return;
    void fetch("/api/agent/enabled?repo=" + encodeURIComponent(repo), {
      redirect: "error",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((r) => setConfigured(r?.enabled === true ? repo : undefined))
      .catch(() => {});
  }, [canWrite, user, repo]);
  const scope = "agent:" + user + ":" + repo + "#" + pr;
  return (
    <AgentSession
      key={repo + "#" + pr}
      scope={scope}
      user={user ?? ""}
      enabled={!!(configured === repo && canWrite && user)}
      repo={repo}
      pr={pr}
    >
      {children}
    </AgentSession>
  );
}

function AgentSession({
  children,
  scope,
  user,
  enabled,
  repo,
  pr,
}: {
  children: ReactNode;
  scope: string;
  user: string;
  enabled: boolean;
  repo: string;
  pr: number;
}) {
  const store = usePRReviewStore();
  const mountedHead = usePRReviewSelector((s) => s.pr.head.sha);
  const [stale, setStale] = useState(false);
  const github = useGitHubStore();
  const [owner, name] = repo.split("/");
  const query = new URLSearchParams({ repo, pr: String(pr) }).toString();
  const [key, setKey] = useState(unlocked?.user === user ? unlocked.key : "");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [log] = useState(createJobLog);
  const [group, setGroup] = useState(empty);
  const [local, setLocal] = useState(() => load(scope).replies);
  const current = useRef(group);
  const [range, setRange] = useState<Range>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  // A username can arrive after the PR mounts. Keep the diff tree mounted
  // while switching the credential and queue to the authenticated account.
  const activeScope = useRef(scope);
  const [account, setAccount] = useState(user);
  if (account !== user) {
    activeScope.current = scope;
    setAccount(user);
    setKey(unlocked?.user === user ? unlocked.key : "");
    setJobs(log.accept([]));
    setLoaded(false);
    setRange(undefined);
    setError("");
    setBusy(false);
    setRefresh(0);
    setLocal(load(scope).replies);
    current.current = empty;
    setGroup(current.current);
  }
  function save(next: Group) {
    current.current = next;
    setGroup(next);
  }
  function remember(replies: Reply[]) {
    if (activeScope.current === scope) setLocal(replies);
    try {
      sessionStorage.setItem(scope, JSON.stringify({ ...empty, replies }));
    } catch {
      report(new Error("Local queue unavailable. Keep this tab open."));
    }
  }
  function syncQueue(next: { revision: number; replies: Reply[] }) {
    if (activeScope.current !== scope) return;
    const updated = reconcileQueue(current.current, next);
    if (updated === current.current) return;
    save(updated);
    setRange(undefined);
  }
  function report(e: unknown) {
    if (activeScope.current !== scope) return;
    setError(e instanceof Error ? e.message : "Could not contact the agent");
  }
  function accept(updated: Job[], summary = false) {
    if (activeScope.current !== scope) return;
    setJobs(log.accept(updated, summary));
    const next = remaining(current.current, updated);
    if (next !== current.current) {
      save(next);
      setRange(undefined);
    }
  }
  const running = jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!enabled || !key) return;
    let closed = false;
    let timer: number | undefined;
    async function poll(wasActive: boolean, summary: boolean) {
      try {
        const result = await request<{
          jobs: Job[];
          queue: { revision: number; replies: Reply[] };
        }>("status?" + query + (summary ? "&summary=1" : ""), key);
        if (closed) return;
        unlocked = { user, key };
        setLoaded(true);
        syncQueue(result.queue);
        const active = result.jobs.some((j) => j.status === "running");
        // Fetch patch bytes once when work finishes, never on the polling interval.
        if (summary && !active) return poll(true, false);
        accept(result.jobs, summary);
        if (active) {
          timer = window.setTimeout(() => poll(true, true), 4000);
        } else if (wasActive) {
          github.invalidateCache(`pr:${repo}/${pr}`);
          const latest = await github.getPR(owner, name, pr);
          if (closed) return;
          // Keep GitHub line numbers paired with the files from the same revision.
          if (latest.head.sha !== mountedHead) {
            setStale(true);
            return;
          }
          const [comments, threads] = await Promise.all([
            github.getPRComments(owner, name, pr),
            github.getReviewThreads(owner, name, pr),
          ]);
          if (!closed) {
            store.setComments(comments);
            store.setReviewThreads(threads.threads);
          }
        }
      } catch (e) {
        if (!closed) report(e);
      }
    }
    void poll(refresh > 0, running);
    const focus = () => {
      void request<{
        queue: { revision: number; replies: Reply[] };
        jobs: Job[];
      }>("status?" + query + "&summary=1", key)
        .then((result) => {
          if (closed) return;
          syncQueue(result.queue);
          if (log.differs(result.jobs)) setRefresh((n) => n + 1);
        })
        .catch((e) => {
          if (!closed) report(e);
        });
    };
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("focus", focus);
      closed = true;
      window.clearTimeout(timer);
    };
  }, [
    enabled,
    key,
    refresh,
    query,
    user,
    github,
    store,
    owner,
    name,
    pr,
    mountedHead,
  ]);
  async function check() {
    setBusy(true);
    setError("");
    setRange(undefined);
    const pending = current.current;
    try {
      const info = await request<Range>(
        "preflight?" +
          query +
          "&roots=" +
          nextBatch(pending)
            .replies.map((r) => r.root)
            .join(","),
        key
      );
      if (current.current !== pending) return;
      setRange(info);
      const baseline =
        info.baseline ??
        (pending.head === info.head && info.commits.includes(pending.baseline)
          ? pending.baseline
          : (info.suggested ?? ""));
      save({ ...pending, head: info.head, baseline });
    } catch (e) {
      report(e);
    } finally {
      if (activeScope.current === scope) setBusy(false);
    }
  }
  async function submit({
    head,
    baseline,
    replies,
    revision,
    pauseId,
  }: Group & { pauseId?: string }) {
    setBusy(true);
    setError("");
    try {
      const job = await request<Job>("jobs", key, {
        repo,
        pr,
        head,
        baseline,
        replies,
        revision,
        pauseId,
      });
      if (activeScope.current !== scope) return;
      accept([job, ...jobs.filter((j) => j.id !== job.id)]);
      setRefresh((n) => n + 1);
    } catch (e) {
      report(e);
    } finally {
      if (activeScope.current === scope) setBusy(false);
    }
  }
  async function changeQueue(root: number, reply: number, remove: boolean) {
    if (!remove) {
      const prior = load(scope).replies.filter((r) => r.reply !== reply);
      remember([...prior, { root, reply }]);
    }
    if (activeScope.current !== scope) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ revision: number; replies: Reply[] }>(
        "queue",
        key,
        { repo, pr, reply, remove, revision: current.current.revision }
      );
      if (activeScope.current !== scope) return;
      syncQueue(result);
      remember(load(scope).replies.filter((r) => r.reply !== reply));
    } catch (e) {
      report(e);
      setRefresh((n) => n + 1);
    } finally {
      if (activeScope.current === scope) setBusy(false);
    }
  }
  function queue(root: number, reply: number) {
    void changeQueue(root, reply, false);
    if (panel.current) panel.current.open = true;
  }
  // Everything else changeQueue reads is a ref, a setter or fixed for this PR.
  const stableQueue = useCallback(queue, [key, scope]);
  const locked = busy || running || stale;
  const bar = !enabled ? null : (
    <details
      ref={panel}
      className="border-b bg-card text-xs max-h-[45vh] overflow-auto shrink-0"
      onKeyDown={(e) => e.stopPropagation()}
    >
      <summary className="cursor-pointer px-4 py-2 font-medium">
        {stale && (
          <span role="alert" className="mr-3 text-amber-500">
            Branch changed. Save drafts and{" "}
            <button
              className="underline"
              onClick={(event) => {
                event.preventDefault();
                window.location.reload();
              }}
            >
              reload files and comments
            </button>
            .
          </span>
        )}
        Agent review · {group.replies.length} queued{" "}
        {running ? "· Running" : jobs[0]?.status === "paused" ? "· Paused" : ""}{" "}
        {error ? "· Needs attention" : ""}
      </summary>
      <div className="px-4 pb-3 space-y-2">
        {!loaded && (
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setError("");
              setKey(String(new FormData(e.currentTarget).get("key")));
              e.currentTarget.reset();
              setRefresh((n) => n + 1);
            }}
          >
            <input
              className="rounded border bg-background px-2"
              name="key"
              type="password"
              required
              autoComplete="off"
              placeholder="Operator key"
              aria-label="Operator key"
            />
            <button className={button}>Unlock agent review</button>
          </form>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {loaded && (
          <>
            <div className="flex flex-wrap gap-2 items-center">
              Codex makes one fix for the group. Claude checks the new diff. If
              either reaches its usage limit, agy takes over that step.
              <button
                className={button}
                disabled={busy}
                onClick={() => {
                  setError("");
                  setRefresh((n) => n + 1);
                }}
              >
                Refresh
              </button>
              <button
                className={button}
                disabled={busy}
                onClick={() => {
                  unlocked = undefined;
                  setKey("");
                  setLoaded(false);
                  setJobs(log.accept([]));
                  setRange(undefined);
                  setError("");
                }}
              >
                Lock
              </button>
            </div>
            {local
              .filter((r) => !group.replies.some((q) => q.reply === r.reply))
              .map(({ root, reply }) => (
                <div key={reply}>
                  Published reply {reply} has a local queue entry.
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() => queue(root, reply)}
                  >
                    Add to shared queue
                  </button>
                  <button
                    className={button}
                    disabled={busy}
                    onClick={() =>
                      remember(local.filter((r) => r.reply !== reply))
                    }
                  >
                    Dismiss local entry
                  </button>
                </div>
              ))}
            {group.replies.map(({ root, reply }) => (
              <div className="flex gap-2 items-center" key={reply}>
                <a
                  className="truncate underline"
                  href={`https://github.com/${repo}/pull/${pr}#discussion_r${reply}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <QueuedReply root={root} reply={reply} />
                </a>
                <button
                  className={button}
                  disabled={busy}
                  onClick={() => void changeQueue(root, reply, true)}
                >
                  Remove from queue
                </button>
              </div>
            ))}
            {group.replies.length > 0 && (
              <div className="flex gap-2 flex-wrap items-center">
                <button disabled={locked} className={button} onClick={check}>
                  {range ? "Recheck commits" : "Check commits"}
                </button>
                {range && (
                  <>
                    <label>
                      Last reviewed{" "}
                      <select
                        disabled={!!range.baseline || locked}
                        className="bg-background border rounded p-1"
                        value={group.baseline}
                        onChange={(e) =>
                          save({ ...group, baseline: e.target.value })
                        }
                      >
                        <option value="">Choose a commit</option>
                        {[...new Set([range.baseline, ...range.commits])].map(
                          (c) =>
                            c && (
                              <option key={c} value={c}>
                                {c.slice(0, 12)}
                              </option>
                            )
                        )}
                      </select>
                    </label>
                    → {range.head.slice(0, 12)}
                    <button
                      disabled={locked || !group.baseline}
                      className={button + " bg-primary text-primary-foreground"}
                      onClick={() => submit(nextBatch(group))}
                    >
                      Confirm and send {nextBatch(group).replies.length} to T3
                    </button>
                  </>
                )}
              </div>
            )}
            {jobs.map((job) => (
              <div className="border-t pt-2" key={job.id}>
                <div>
                  {job.status} · {job.stage} · {job.replies.length} threads{" "}
                  {job.fixRun && <> · Fix by {job.fixRun.provider}</>}
                  {job.reviewRun && <> · Review by {job.reviewRun.provider}</>}
                  {job.error && (
                    <span className="text-destructive">{job.error}</span>
                  )}
                </div>
                {jobs[0].id === job.id && (
                  <ResumeGroup
                    job={job}
                    busy={busy || running}
                    stale={stale}
                    onResume={() => submit(job)}
                  />
                )}
                {job.patch && <AgentPatch job={job} />}
              </div>
            ))}
          </>
        )}
      </div>
    </details>
  );
  return (
    <AgentProvider
      bar={bar}
      jobs={jobs}
      replies={group.replies}
      queue={
        enabled && loaded && !stale && !busy && group.replies.length < 30
          ? stableQueue
          : undefined
      }
    >
      {children}
    </AgentProvider>
  );
}
function QueuedReply({ root, reply }: Reply) {
  const comment = usePRReviewSelector((s) =>
    s.comments.find((c) => c.id === reply)
  );
  const thread = usePRReviewSelector((s) =>
    s.reviewThreads.find((t) => t.comments.nodes[0]?.databaseId === root)
  );
  const entry =
    comment ?? thread?.comments.nodes.find((c) => c.databaseId === reply);
  return entry ? (
    <>
      {entry.path} · {entry.body.slice(0, 96)}
    </>
  ) : (
    <>
      Thread {root} · Reply {reply}
    </>
  );
}
export function AgentPatch({
  job,
}: {
  job: Pick<Job, "baseline" | "tip" | "patch">;
}) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary className="cursor-pointer">
        Show changes · {job.baseline.slice(0, 12)} → {job.tip?.slice(0, 12)}
      </summary>
      {expanded && (
        <pre className="overflow-auto bg-muted p-2">{job.patch}</pre>
      )}
    </details>
  );
}
