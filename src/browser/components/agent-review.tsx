import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePRReviewSelector } from "../contexts/pr-review";
import { useCurrentUser } from "../contexts/github";
import { useCanWrite } from "../contexts/auth";

type Reply = { root: number; reply: number };
type Group = { head: string; baseline: string; replies: Reply[] };
type Provider = "Codex" | "Claude" | "agy";
type Job = Group & {
  fixRun?: { provider: Provider };
  reviewRun?: { provider: Provider };
  id: string;
  status: "running" | "paused" | "failed" | "done";
  pauseId?: string;
  stage: string;
  result?: string;
  recorded?: boolean;
  recordingError?: string;
  error?: string;
  retryable?: boolean;
  tip?: string;
  patch?: string;
  comments: { id: number; provider: Provider; role?: "fix" | "review" }[];
};
const button = "rounded border px-2 py-1 hover:bg-muted disabled:opacity-50";

export function withCachedPatches(previous: Job[], summary: Job[]) {
  const patches = new Map(previous.map((j) => [j.id, j.patch]));
  return summary.map((j) => ({ ...j, patch: patches.get(j.id) }));
}

const noLabels: ReadonlyMap<number, string> = new Map();
// Returns the previous map when nothing changed, so a poll does not re-render badges.
export function agentLabels(jobs: Job[], previous = noLabels) {
  const labels = new Map<number, string>();
  for (const { comments } of jobs)
    for (const { id, provider, role } of comments) {
      const fix = role ? role === "fix" : provider === "Codex";
      if (labels.has(id) || (!role && provider === "agy")) continue;
      labels.set(id, provider + (fix ? " · Fix" : " · Review"));
    }
  const same =
    labels.size === previous.size &&
    [...labels].every(([id, label]) => previous.get(id) === label);
  return same ? previous : labels;
}

type Draft = {
  message: string;
  id?: string;
  head?: string;
  ids?: number[];
  // Instructions of stopped groups, until it is clear whether they were used.
  held?: { id: string; message: string }[];
};
// Frees the form once its group stops, and puts instructions back if no fix came
// of them. Never replaces text the user has typed since.
export function settleDraft(draft: Draft, jobs: Job[]): Draft {
  const receipt = jobs.find((j) => j.id === draft.id);
  let next = draft;
  if (receipt && receipt.status !== "running") {
    const { message } = draft;
    const held = [...(draft.held ?? []), { id: receipt.id, message }];
    next = { message: "", held: held.filter((h) => h.message) };
  }
  for (const entry of [...(next.held ?? [])].reverse()) {
    const job = jobs.find((j) => j.id === entry.id);
    if (!job || job.status === "running") continue;
    const superseded = job !== jobs[0];
    const unused =
      job.status === "failed"
        ? !job.retryable
        : job.status === "paused" && superseded && !job.tip;
    // The worker still has to say whether an older group came to anything.
    const undecided =
      job.tip === job.head
        ? !job.comments.length
        : ["Preparing fix", "Checking push"].includes(job.stage);
    if (!unused && job.status !== "done" && (!superseded || undecided))
      continue;
    if (unused && (next.id || next.message)) continue;
    next = {
      ...next,
      message: unused ? entry.message : next.message,
      held: next.held?.filter((h) => h !== entry),
    };
  }
  return next;
}

// The worker answered that it did not take this request. Any other failure
// leaves the outcome unknown.
class Rejected extends Error {}
async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch("/api/agent/" + path, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    referrerPolicy: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
  if (response.ok) return response.json();
  const { error = "Agent request failed" } = await response
    .json()
    .catch(() => ({}));
  throw [409, 413].includes(response.status)
    ? new Rejected(error)
    : new Error(error);
}

// Separate contexts: every mounted comment reads the labels, only the footer
// changes while typing or polling.
const LabelsContext = createContext(noLabels);
const BarContext = createContext<ReactNode>(null);
export function ResumeGroup({
  job,
  busy,
  stale,
  onResume,
}: {
  job: Pick<Job, "status" | "retryable" | "pauseId" | "tip">;
  busy: boolean;
  stale: boolean;
  onResume: () => void;
}) {
  const paused = job.status === "paused" && job.pauseId;
  if (!paused && !(job.status === "failed" && job.retryable)) return null;
  // A pushed fix makes the mounted diff stale. Resuming is still safe because the
  // server checks the branch against the saved tip first.
  return (
    <button
      className={button}
      disabled={busy || (stale && !job.tip)}
      onClick={onResume}
    >
      {paused ? (job.tip ? "Resume review" : "Retry fix") : "Resume group"}
    </button>
  );
}

export function AgentBar() {
  return useContext(BarContext);
}
export function AgentBadge({ id }: { id: number }) {
  const label = useContext(LabelsContext).get(id);
  return label ? (
    <span className="rounded bg-muted px-1.5 text-xs font-medium">{label}</span>
  ) : null;
}
export function AgentReview({ children }: { children: ReactNode }) {
  const owner = usePRReviewSelector((s) => s.owner);
  const name = usePRReviewSelector((s) => s.repo);
  const pr = usePRReviewSelector((s) => s.pr.number);
  const user = useCurrentUser()?.login;
  const canWrite = useCanWrite();
  const repo = owner + "/" + name;
  const open = usePRReviewSelector((s) => s.pr.state === "open");
  const mountedHead = usePRReviewSelector((s) => s.pr.head.sha);
  const comments = usePRReviewSelector((s) => s.comments);
  const timeline = usePRReviewSelector((s) => s.timeline);
  const threads = usePRReviewSelector((s) => s.reviewThreads);
  const [configured, setConfigured] = useState<string>();
  useEffect(() => {
    if (!canWrite || !user) return;
    let closed = false;
    void request<{ enabled: boolean }>(
      "enabled?repo=" + encodeURIComponent(repo)
    )
      .then(
        (r) => !closed && setConfigured(r?.enabled === true ? repo : undefined)
      )
      .catch(() => {
        if (!closed) setConfigured("error");
      });
    return () => {
      closed = true;
    };
  }, [canWrite, user, repo]);
  const scope = "t3-send:" + user + ":" + repo + "#" + pr;
  return (
    <AgentSession
      mountedHead={mountedHead}
      comments={comments}
      timeline={timeline}
      threads={threads}
      scope={scope}
      open={open}
      enabled={!!(configured === repo && canWrite && user)}
      repo={repo}
      pr={pr}
    >
      {children}
      {configured === "error" && (
        <div role="alert">
          Could not check T3 availability. Reload to retry.
        </div>
      )}
    </AgentSession>
  );
}

type Session = {
  mountedHead: string;
  comments?: unknown;
  timeline?: unknown;
  threads?: unknown;
  scope: string;
  enabled: boolean;
  open: boolean;
  repo: string;
  pr: number;
};
export function AgentSession({
  children,
  ...session
}: Session & { children: ReactNode }) {
  const { scope, enabled } = session;
  const [published, setPublished] = useState({ scope, labels: noLabels });
  const publish = useCallback(
    (jobs: Job[]) =>
      setPublished((old) => {
        const current = old.scope === scope;
        const labels = agentLabels(jobs, current ? old.labels : noLabels);
        return current && labels === old.labels ? old : { scope, labels };
      }),
    [scope]
  );
  // The key discards everything held for another account or PR, including
  // responses still on their way, without remounting the page in children.
  const bar = enabled && (
    <AgentFooter key={scope} {...session} onJobs={publish} />
  );
  return (
    <BarContext.Provider value={bar}>
      <LabelsContext.Provider
        value={published.scope === scope ? published.labels : noLabels}
      >
        {children}
      </LabelsContext.Provider>
    </BarContext.Provider>
  );
}

function AgentFooter({
  mountedHead,
  comments,
  timeline,
  threads,
  scope,
  open,
  repo,
  pr,
  onJobs,
}: Session & { onJobs: (jobs: Job[]) => void }) {
  const query = new URLSearchParams({ repo, pr: String(pr) }).toString();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [inbox, setInbox] = useState<Inbox>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => restore(scope));
  const sending = useRef(false);
  const running = jobs.some((j) => j.status === "running");
  const eligible = open && inbox?.eligible !== false;
  const stale = eligible && !!inbox && mountedHead !== inbox.head;
  // A request the worker has not accounted for yet. Its payload stays fixed, and
  // sending it again under the same ID cannot start a second job.
  const unconfirmed = !!draft.id && !jobs.some((j) => j.id === draft.id);
  function save(change: Draft) {
    const next = { held: draft.held, ...change };
    setDraft(next);
    try {
      sessionStorage.setItem(scope, JSON.stringify(next));
    } catch {}
  }
  useEffect(() => {
    let closed = false;
    let timer: number;
    async function sync(summary = false) {
      try {
        const status = await request<{ jobs: Job[] }>(
          "status?" + query + (summary ? "&summary=1" : "")
        );
        if (closed) return;
        const active = status.jobs.some((j) => j.status === "running");
        if (summary && !active) return sync(false);
        setJobs((old) =>
          summary ? withCachedPatches(old, status.jobs) : status.jobs
        );
        if (active) {
          timer = window.setTimeout(() => sync(true), 4000);
          return;
        }
        if (open) {
          const next = await request<Inbox>("inbox?" + query);
          if (closed) return;
          setInbox(next);
        }
        setError((old) => (old.startsWith("Refresh failed") ? "" : old));
      } catch (e) {
        if (!closed) {
          setError("Refresh failed. " + String(e));
          timer = window.setTimeout(() => sync(), 30000);
        }
      }
    }
    const delay = window.setTimeout(() => sync(), 300);
    const focus = () => setRefresh((n) => n + 1);
    if (open) window.addEventListener("focus", focus);
    return () => {
      closed = true;
      window.clearTimeout(delay);
      window.clearTimeout(timer);
      window.removeEventListener("focus", focus);
    };
  }, [open, query, refresh, comments, threads, timeline]);
  useEffect(() => onJobs(jobs), [jobs, onJobs]);
  useEffect(() => {
    const next = settleDraft(draft, jobs);
    if (next === draft) return;
    save(next);
    if (next.id !== draft.id) setError("");
  }, [jobs, draft.id]);
  async function send(resume?: Job) {
    if (sending.current || (!resume && !inbox && !draft.id)) return;
    sending.current = true;
    setBusy(true);
    setError("");
    const { held, ...typed } = draft;
    const submission = {
      head: inbox?.head,
      ids: inbox?.ids,
      ...typed,
      id: draft.id ?? crypto.randomUUID(),
    };
    try {
      if (!resume) save(submission);
      const job = await request<Job>(
        resume ? "resume" : "send",
        resume
          ? { repo, pr, id: resume.id, pauseId: resume.pauseId }
          : { repo, pr, ...submission }
      );
      setJobs((old) => [job, ...old.filter((j) => j.id !== job.id)]);
      if (!resume) {
        setInbox(undefined);
      }
    } catch (e) {
      if (!resume && e instanceof Rejected) save({ message: draft.message });
      setError(String(e));
    } finally {
      sending.current = false;
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }
  const latest = jobs[0];
  if (!eligible && !latest) return null;
  return (
    <div className="shrink-0 border-t bg-background px-3 py-2 text-sm max-h-[35vh] overflow-auto">
      <div
        role="status"
        className="flex flex-wrap items-center gap-2 text-xs mb-1"
      >
        {eligible && inbox && (
          <span>
            {inbox.ids.length} new comment{inbox.ids.length === 1 ? "" : "s"}
          </span>
        )}
        {latest && (
          <>
            {" "}
            • T3 {latest.status} · {latest.stage} {latest.error}
            {eligible && (
              <ResumeGroup
                job={latest}
                busy={busy || running}
                stale={stale}
                onResume={() => send(latest)}
              />
            )}
            {latest.result && (
              <details>
                <summary>T3 response</summary>
                <p className="whitespace-pre-wrap">{latest.result}</p>
              </details>
            )}
            <AgentRecording job={latest} query={query} />
            {latest.patch && <AgentPatch job={latest} />}
          </>
        )}
        {stale && (
          <button className="underline" onClick={() => location.reload()}>
            Branch changed. Reload PR
          </button>
        )}
      </div>
      {error && (
        <div role="alert" className="text-destructive">
          {error}
        </div>
      )}
      {eligible && unconfirmed && !busy && (inbox || error) && (
        <div className="text-xs">
          T3 has not confirmed your last request. Send it again to check. It
          will not run twice.
        </div>
      )}
      {eligible && (
        <SendForm
          message={draft.message}
          count={inbox?.ids.length ?? 0}
          disabled={!unconfirmed && (!!draft.id || !inbox || running || stale)}
          busy={busy}
          locked={!!draft.id}
          onChange={(message) => save({ message })}
          onSubmit={() => send()}
        />
      )}
    </div>
  );
}
type Inbox = { ids: number[]; head: string; eligible?: boolean };
function restore(scope: string): Draft {
  try {
    const data = JSON.parse(sessionStorage.getItem(scope) ?? "null");
    if (typeof data?.message === "string") return data;
  } catch {}
  return { message: "" };
}
export function SendForm({
  message,
  count,
  locked,
  disabled,
  busy,
  onChange,
  onSubmit,
}: {
  message: string;
  locked?: boolean;
  count: number;
  disabled: boolean;
  busy: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  return (
    <form
      className="flex items-end gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <textarea
        rows={1}
        className="min-w-0 flex-1 rounded-md border px-3 py-2 bg-background"
        aria-label="Instructions for T3"
        placeholder="Additional instructions (optional)"
        maxLength={8000}
        value={message}
        disabled={busy || locked}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="submit"
        className={
          button +
          " bg-primary text-primary-foreground hover:bg-primary/90 py-2"
        }
        disabled={busy || disabled || (!locked && !count && !message.trim())}
      >
        {busy ? "Sending…" : "Send to T3"}
      </button>
    </form>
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

export function AgentRecording({
  job,
  query,
}: {
  job: Pick<Job, "recordingError" | "recorded" | "tip" | "id">;
  query: string;
}) {
  if (job.recordingError) return <span>{job.recordingError}</span>;
  if (!job.recorded) return null;
  return (
    <details>
      <summary>App recording · {job.tip?.slice(0, 8)}</summary>
      <video
        controls
        preload="none"
        className="max-h-[24vh] max-w-full"
        src={
          "/api/agent/recording?" + query + "&id=" + encodeURIComponent(job.id)
        }
      />
    </details>
  );
}
