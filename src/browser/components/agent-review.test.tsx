import { test, expect } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  agentLabels,
  AgentProvider,
  createJobLog,
  nextBatch,
  reconcileQueue,
  remaining,
  AgentPatch,
  ResumeGroup,
  useAgentLabel,
  useAgentQueue,
  withCachedPatches,
} from "./agent-review";

test("a restored queue drops only acknowledged reply IDs and keeps new work in the same thread", () => {
  const group = {
    head: "a",
    baseline: "b",
    replies: [
      { root: 1, reply: 2 },
      { root: 3, reply: 4 },
    ],
  };
  const job = {
    ...group,
    id: "job",
    status: "running" as const,
    stage: "fix",
    comments: [
      { id: 10, provider: "Codex" as const },
      { id: 11, provider: "Claude" as const },
      { id: 12, provider: "agy" as const, role: "fix" as const },
      { id: 13, provider: "agy" as const, role: "review" as const },
    ],
  };
  expect(remaining(group, [])).toBe(group);
  const full = Array.from({ length: 32 }, (_, i) => ({ root: 1, reply: i }));
  expect(nextBatch({ ...group, replies: full }).replies).toEqual(
    full.slice(0, 30)
  );
  expect(remaining(group, [job]).replies).toEqual([]);
  const next = { root: 1, reply: 5 };
  expect(
    remaining({ ...group, replies: [...group.replies, next] }, [job]).replies
  ).toEqual([next]);
  const failed = { ...job, status: "failed" as const };
  expect(remaining(group, [{ ...failed, retryable: false }])).toBe(group);
  expect(remaining(group, [{ ...failed, retryable: true }]).replies).toEqual(
    []
  );
  expect([...agentLabels([job])]).toEqual([
    [10, "Codex · Fix"],
    [11, "Claude · Review"],
    [12, "agy · Fix"],
    [13, "agy · Review"],
  ]);
});

test("each round shows its range without mounting the patch until expanded", () => {
  const output = renderToStaticMarkup(
    <AgentPatch
      job={{
        baseline: "db741b90",
        tip: "ca664821",
        patch: "-old\n+<script>new</script>",
      }}
    />
  );
  expect(output).toContain("db741b90 → ca664821");
  expect(output).not.toContain("<pre");
});

test("status polling retains only patches for matching job IDs", () => {
  const base = {
    head: "abc",
    baseline: "def",
    status: "running" as const,
    stage: "review",
    replies: [],
    comments: [],
  };
  const old = { ...base, id: "old", patch: "first diff" };
  const current = { ...base, id: "new", patch: undefined };
  expect(withCachedPatches([old], [current, { ...base, id: "old" }])).toEqual([
    current,
    old,
  ]);
});

test("a stale full diff permits resuming only the saved review", () => {
  const render = (stage: string) =>
    renderToStaticMarkup(
      <ResumeGroup
        job={{ status: "paused", pauseId: "pause", stage }}
        stale
        busy={false}
        onResume={() => {}}
      />
    );
  expect(render("Codex fix")).toContain("Retry fix");
  expect(render("Codex fix")).toContain(" disabled=");
  for (const stage of ["Claude review", "Claude reviewing changes"]) {
    expect(render(stage)).toContain("Resume review");
    expect(render(stage)).not.toContain(" disabled=");
  }
});

test("a focus check compares against the jobs accepted last", () => {
  const job = {
    id: "a",
    head: "a",
    baseline: "b",
    status: "running" as const,
    stage: "fix",
    replies: [],
    comments: [],
  };
  const done = { ...job, status: "done" as const };
  const { accept, differs } = createJobLog();
  expect(differs([job])).toBe(true);
  accept([job]);
  accept([done]);
  expect(differs([{ ...done }])).toBe(false);
  expect(differs([job])).toBe(true);
  accept([{ ...job, id: "b" }, done], true);
  expect(differs([{ ...job, id: "b" }])).toBe(false);
});

test("a poll renders only the comments and threads whose own state changed", () => {
  // The readers render nothing, so React needs only an inert container.
  const document = { addEventListener() {}, activeElement: null };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: document,
    addEventListener() {},
  } as unknown as Element;
  const globals = globalThis as Record<string, unknown>;
  const { window, IS_REACT_ACT_ENVIRONMENT } = globals;
  globals.window = { document, HTMLIFrameElement: class {} };
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const renders: string[] = [];
  function Badge({ id }: { id: number }) {
    renders.push(id + ":" + useAgentLabel(id));
    return null;
  }
  function Thread({ root }: { root: number }) {
    renders.push(root + ":" + !!useAgentQueue(root));
    return null;
  }
  const children = [
    <Badge key="a" id={10} />,
    <Badge key="b" id={11} />,
    <Thread key="c" root={1} />,
    <Thread key="d" root={2} />,
  ];
  const queue = () => {};
  const root = createRoot(container);
  // Each poll delivers new objects, as a parsed response does.
  function poll(replies: number[], ids: number[]) {
    renders.length = 0;
    act(() =>
      root.render(
        <AgentProvider
          bar={"Running " + ids.length}
          queue={queue}
          replies={replies.map((root) => ({ root, reply: root + 100 }))}
          jobs={[
            {
              id: "job",
              head: "a",
              baseline: "b",
              status: "running",
              stage: "review",
              replies: [],
              comments: ids.map((id) => ({ id, provider: "Codex" })),
            },
          ]}
        >
          {children}
        </AgentProvider>
      )
    );
    return [...renders];
  }
  try {
    poll([1], [10]);
    expect(poll([1], [10])).toEqual([]);
    expect(poll([1], [10, 11])).toEqual(["11:Codex · Fix"]);
    expect(poll([1, 2], [10, 11])).toEqual(["2:false"]);
    act(() => root.unmount());
  } finally {
    Object.assign(globals, { window, IS_REACT_ACT_ENVIRONMENT });
  }
});

test("stale queue polls preserve the selection and a shared edit resets the range", () => {
  const group = {
    revision: 3,
    head: "a",
    baseline: "b",
    replies: [{ root: 1, reply: 2 }],
  };
  for (const revision of [2, 3])
    expect(reconcileQueue(group, { revision, replies: [] })).toBe(group);
  expect(reconcileQueue(group, { revision: 4, replies: [] })).toEqual({
    head: "",
    baseline: "",
    revision: 4,
    replies: [],
  });
});
