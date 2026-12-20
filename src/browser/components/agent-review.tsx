import {
  createContext,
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

export function agentLabel(jobs: Job[], id: number) {
  for (const job of jobs) {
    const comment = job.comments.find((c) => c.id === id);
    if (comment) {
      const role =
        comment.role ??
        (comment.provider === "Claude"
          ? "review"
          : comment.provider === "Codex"
            ? "fix"
            : undefined);
      if (role)
        return comment.provider + (role === "review" ? " · Review" : " · Fix");
    }
  }
}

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
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Agent request failed");
  return result;
}

const AgentContext = createContext<{
  jobs: Job[];
  bar: ReactNode;
}>({ jobs: [], bar: null });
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
  // A pushed fix makes the mounted diff stale. The reviewer can still check the
  // saved patch because the server verifies its tip again before resuming.
  return (
    <button
      className={button}
      disabled={busy || (stale && !(paused && job.tip))}
      onClick={onResume}
    >
      {paused ? (job.tip ? "Resume review" : "Retry fix") : "Resume group"}
    </button>
  );
}

export function AgentBar() {
  return useContext(AgentContext).bar;
}
export function AgentBadge({ id }: { id: number }) {
  const label = agentLabel(useContext(AgentContext).jobs, id);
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
      key={scope}
      scope={scope}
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

export function AgentSession({
  mountedHead,
  comments,
  timeline,
  threads,
  children,
  scope,
  enabled,
  repo,
  pr,
}: {
  mountedHead: string;
  comments?: unknown;
  timeline?: unknown;
  threads?: unknown;
  children: ReactNode;
  scope: string;
  enabled: boolean;
  repo: string;
  pr: number;
}) {
  const query = new URLSearchParams({ repo, pr: String(pr) }).toString();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [inbox, setInbox] = useState<Inbox>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState(() => restore(scope));
  const sending = useRef(false);
  const running = jobs.some((j) => j.status === "running");
  const stale = !!inbox && mountedHead !== inbox.head;
  function save(next: Draft) {
    setDraft(next);
    try {
      sessionStorage.setItem(scope, JSON.stringify(next));
    } catch {}
  }
  useEffect(() => {
    if (!enabled) return;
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
        const next = await request<Inbox>("inbox?" + query);
        if (!closed) {
          setInbox(next);
          setError((old) => (old.startsWith("Refresh failed") ? "" : old));
        }
      } catch (e) {
        if (!closed) {
          setError("Refresh failed. " + String(e));
          timer = window.setTimeout(() => sync(), 30000);
        }
      }
    }
    const delay = window.setTimeout(() => sync(), 300);
    const focus = () => setRefresh((n) => n + 1);
    window.addEventListener("focus", focus);
    return () => {
      closed = true;
      window.clearTimeout(delay);
      window.clearTimeout(timer);
      window.removeEventListener("focus", focus);
    };
  }, [enabled, query, refresh, comments, threads, timeline]);
  useEffect(() => {
    const receipt = jobs.find((j) => j.id === draft.id);
    if (
      receipt &&
      (receipt.tip || receipt.status === "failed" || receipt.status === "done")
    ) {
      save({
        message:
          receipt.status === "failed" && !receipt.tip ? draft.message : "",
      });
      setError("");
    }
  }, [jobs, draft.id]);
  async function send(resume?: Job) {
    if (sending.current || (!resume && !inbox)) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const id = draft.id ?? crypto.randomUUID();
      if (!resume) save({ ...draft, id });
      const job = await request<Job>(
        resume ? "resume" : "send",
        resume
          ? { repo, pr, id: resume.id, pauseId: resume.pauseId }
          : { repo, pr, id, ...inbox, message: draft.message }
      );
      setJobs((old) => [job, ...old.filter((j) => j.id !== job.id)]);
      if (!resume) {
        setInbox(undefined);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      sending.current = false;
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }
  const latest = jobs[0];
  const bar = enabled && (
    <div className="shrink-0 border-t bg-background px-3 py-2 text-sm max-h-[35vh] overflow-auto">
      <div
        role="status"
        className="flex flex-wrap items-center gap-2 text-xs mb-1"
      >
        {inbox && (
          <span>
            {inbox.ids.length} new comment{inbox.ids.length === 1 ? "" : "s"}
          </span>
        )}
        {latest && (
          <>
            {" "}
            • T3 {latest.status} · {latest.stage} {latest.error}
            <ResumeGroup
              job={latest}
              busy={busy || running}
              stale={stale}
              onResume={() => send(latest)}
            />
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
      <SendForm
        message={draft.message}
        count={inbox?.ids.length ?? 0}
        disabled={!inbox || busy || running || stale}
        busy={busy}
        locked={!!draft.id && jobs.some((j) => j.id === draft.id)}
        onChange={(message) => save({ message })}
        onSubmit={() => send()}
      />
    </div>
  );
  return (
    <AgentContext.Provider value={{ jobs, bar }}>
      {children}
    </AgentContext.Provider>
  );
}
type Inbox = { ids: number[]; head: string };
type Draft = { message: string; id?: string };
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
        disabled={locked || disabled || (!count && !message.trim())}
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
