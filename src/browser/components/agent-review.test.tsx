import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  agentLabel,
  reconcileQueue,
  remaining,
  AgentPatch,
  ResumeGroup,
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
  expect(remaining(group, [job]).replies).toEqual([]);
  const next = { root: 1, reply: 5 };
  expect(
    remaining({ ...group, replies: [...group.replies, next] }, [job]).replies
  ).toEqual([next]);
  expect(agentLabel([job], 10)).toBe("Codex · Fix");
  expect(agentLabel([job], 11)).toBe("Claude · Review");
  expect(agentLabel([job], 12)).toBe("agy · Fix");
  expect(agentLabel([job], 13)).toBe("agy · Review");
  expect(agentLabel([job], 2)).toBeUndefined();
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
  const render = (tip?: string) =>
    renderToStaticMarkup(
      <ResumeGroup
        job={{ status: "paused", pauseId: "pause", tip }}
        stale
        busy={false}
        onResume={() => {}}
      />
    );
  expect(render()).toContain(" disabled=");
  expect(render("pushed")).toContain("Resume review");
  expect(render("pushed")).not.toContain(" disabled=");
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
