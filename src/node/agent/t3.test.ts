import type { WorkflowRequest as Request } from "../../../deploy/pulldash";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { review, codex } from "./runner";
import { session, ProviderPaused, workflowResult } from "./t3";

function fakeCLI() {
  const calls: Request[] = [];
  let latestRunId = 0;
  const command = {
    async show(threadId: string) {
      const last = calls.at(-1)!;
      return {
        thread: {
          threadId,
          providerInstanceId: last.instanceId,
          model: last.model,
          status: "completed",
          latestRunId: String(latestRunId),
          pendingRequestCount: 0,
        },
        error: "",
      };
    },
    async turn(request: Request) {
      calls.push(request);
      return {
        threadId: request.threadId ?? request.instanceId + "-thread",
        runId: String(++latestRunId),
        failed: false,
        output:
          request.role === "Codex"
            ? {
                read: request.threadId ? [] : ["a.ts"],
                summary: "no fix needed",
                edits: [],
              }
            : { text: "No new findings" },
      };
    },
  };
  return { calls, command };
}

test("workflow journal binds a single local agent turn to the request and stage", () => {
  using db = new Database(":memory:");
  db.exec(`CREATE TABLE workflow_runs (run_id,workflow,version,idempotency_key,status,result_json);
    CREATE TABLE workflow_steps (run_id,kind,name,environment_id,thread_id,turn_id,status,attempts);
    INSERT INTO workflow_runs VALUES ('id','pulldash',1,'key','waiting',NULL);
    INSERT INTO workflow_steps VALUES ('id','agent','Claude',NULL,'workflow:t','turn','running',1)`);
  const read = () => workflowResult(db, "id", "key", "Claude");
  expect(read()).toBeUndefined();
  db.exec(`UPDATE workflow_runs SET status='completed', result_json='{"output":{"text":"ok"}}';
    UPDATE workflow_steps SET status='completed'`);
  expect(read()).toEqual({
    threadId: "workflow:t",
    runId: "turn",
    failed: false,
    output: { text: "ok" },
  });
  expect(() => workflowResult(db, "id", "other", "Claude")).toThrow();
  expect(() => workflowResult(db, "id", "key", "Codex")).toThrow();
  db.exec(`UPDATE workflow_runs SET result_json='{"failed":true}'`);
  expect(read).toThrow();
  db.exec("UPDATE workflow_steps SET status='failed'");
  expect(read()?.failed).toBe(true);
  db.exec("UPDATE workflow_steps SET attempts=2");
  expect(read).toThrow();
});

test("one Codex thread handles file reads and Claude checks only the supplied range in a fresh thread", async () => {
  const { command, calls } = fakeCLI();
  const propose = codex(session("Codex", "dedicated", command));
  expect((await propose("queue")).read).toEqual(["a.ts"]);
  expect((await propose("file secret canary")).run).toEqual({
    provider: "Codex",
    threadId: "codex-thread",
    runId: "2",
  });
  const result = await review(
    "concern",
    "+new",
    session("Claude", "dedicated", command)
  );
  expect(result).toEqual({
    text: "No new findings",
    run: { provider: "Claude", threadId: "claudeAgent-thread", runId: "3" },
  });
  expect(calls.map((c) => [c.instanceId, c.threadId])).toEqual([
    ["codex", undefined],
    ["codex", "codex-thread"],
    ["claudeAgent", undefined],
  ]);
  expect(calls[2].prompt).toEndWith("concern\n\nIncremental diff:\n+new");
  expect(calls[2].prompt).not.toContain("canary");
  await expect(
    review(
      "x".repeat(300000),
      "y".repeat(300000),
      session("Claude", "dedicated", command)
    )
  ).rejects.toThrow("oversized");
});

test("unverified errors, stale or mismatched T3 results stop without fallback or leaking diagnostics", async () => {
  for (const failure of [
    "limit",
    "waiting",
    "wrongProvider",
    "laterRun",
    "busy",
    "malformed",
  ]) {
    const { command, calls } = fakeCLI();
    const ask = session("Claude", "dedicated", {
      async turn(request) {
        const response = await command.turn(request);
        if (failure === "limit") throw new Error("private error detail");
        if (failure === "malformed")
          return { ...response, output: { text: 42 } };
        return response;
      },
      async show(id) {
        const response = await command.show(id);
        if (failure === "waiting") response.thread.status = "waiting";
        if (failure === "wrongProvider")
          response.thread.providerInstanceId = "codex";
        if (failure === "laterRun") response.thread.latestRunId = "later";
        if (failure === "busy") response.thread.pendingRequestCount = 1;
        return response;
      },
    });
    const result = await review("concern", "patch", ask).catch((e) => e);
    expect(result).toBeInstanceOf(ProviderPaused);
    expect(result.message).not.toContain("private");
    expect(calls.filter((c) => !c.threadId)).toHaveLength(1);
  }
});

function cappedCLI(
  role: "Codex" | "Claude",
  message: string,
  secondaryCapped = false
) {
  const { command, calls } = fakeCLI();
  let failed = "";
  return {
    calls,
    command: {
      async show(id: string) {
        const response = await command.show(id);
        if (failed) {
          response.thread.status = "failed";
          response.error = failed;
        }
        return response;
      },
      async turn(request: Request) {
        const response = await command.turn(request);
        failed =
          request.instanceId === "antigravity"
            ? secondaryCapped
              ? "RESOURCE_EXHAUSTED"
              : ""
            : role === "Claude" || request.threadId
              ? message
              : "";
        return { ...response, failed: !!failed };
      },
    },
  };
}

test("a verified Codex cap during file reads restarts agy with the whole batch and keeps using its thread", async () => {
  const { command, calls } = cappedCLI(
    "Codex",
    "ChatGPT usage limit was reached"
  );
  const propose = codex(session("Codex", "dedicated", command));
  await propose("queue");
  const result = await propose("contents", () => "queue paths contents");
  expect(result.run.provider).toBe("agy");
  const fallback = calls.find((c) => c.instanceId === "antigravity")!;
  expect(fallback.model).toBe("gemini-4-neon");
  expect(fallback.prompt).toEndWith("queue paths contents");
  expect((await propose("more files")).run.threadId).toBe(result.run.threadId);
  expect(calls.filter((c) => !c.threadId)).toHaveLength(2);
});

test("Claude's verified cap preserves the review range, other failures pause, and agy never falls back again", async () => {
  for (const [message, second, expected] of [
    ["Claude usage limit reached", false, "agy"],
    ["Claude API rate limit reached", true, "paused"],
    ["ChatGPT usage limit was reached", false, "Claude"],
    ["service unavailable", false, "Claude"],
  ] as const) {
    const { command, calls } = cappedCLI("Claude", message, second);
    const ask = session("Claude", "dedicated", command);
    const result = await review("finding", "+delta", ask).catch((e) => e);
    const starts = calls.filter((c) => !c.threadId);
    expect(starts).toHaveLength(expected === "Claude" ? 1 : 2);
    if (starts.length === 2) expect(starts[1].prompt).toBe(starts[0].prompt);
    if (expected === "agy") expect(result.run.provider).toBe("agy");
    else {
      expect(result).toBeInstanceOf(ProviderPaused);
      expect(result.provider).toBe(expected === "paused" ? "agy" : "Claude");
    }
  }
});
