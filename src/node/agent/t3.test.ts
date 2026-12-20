import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { review, codex } from "./runner";
import { session, ProviderPaused } from "./t3";

function fakeCLI(fallbackRole?: "Codex" | "Claude") {
  const calls: { args: string[]; input: string }[] = [];
  let threadId = "",
    providerInstanceId = "",
    model = "",
    latestRunId = 0;
  async function command(args: string[], input: string) {
    calls.push({ args, input });
    const flag = (name: string) => args[args.indexOf(name) + 1];
    if (args[1] === "show") {
      expect(args).toEqual([
        "thread",
        "show",
        threadId,
        "--messages",
        "0",
        "--json",
      ]);
      return JSON.stringify({
        thread: {
          threadId,
          providerInstanceId,
          model,
          status: "completed",
          latestRunId: String(latestRunId),
          pendingRequestCount: 0,
        },
      });
    }
    if (args[1] === "start") {
      providerInstanceId = flag("--provider");
      model = flag("--model");
      threadId = providerInstanceId + "-thread";
    } else expect(args.slice(0, 4)).toEqual(["thread", "send", threadId, "-"]);
    const schema = JSON.parse(readFileSync(flag("--output-schema"), "utf8"));
    const fix =
      providerInstanceId === "codex" ||
      (providerInstanceId === "antigravity" && fallbackRole === "Codex");
    expect(schema.required).toEqual(
      fix ? ["read", "edits", "summary"] : ["text"]
    );
    const output = fix
      ? {
          read: args[1] === "start" ? ["a.ts"] : [],
          summary: "no fix needed",
          edits: [],
        }
      : { text: "No new findings" };
    return JSON.stringify({
      threadId,
      runId: String(++latestRunId),
      status: "completed",
      output,
    });
  }
  return { calls, command };
}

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
  const turns = calls.filter((c) => c.args[1] !== "show");
  expect(turns.map((c) => c.args.slice(0, 4))).toEqual([
    ["thread", "start", "dedicated", "-"],
    ["thread", "send", "codex-thread", "-"],
    ["thread", "start", "dedicated", "-"],
  ]);
  expect(turns[2].input).toEndWith("concern\n\nIncremental diff:\n+new");
  expect(turns[2].input).not.toContain("canary");
  expect(turns[1].args.join(" ")).not.toContain("canary");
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
    const ask = session("Claude", "dedicated", async (args, input) => {
      const response = JSON.parse(await command(args, input));
      if (failure === "limit") throw new Error("private error detail");
      if (failure === "waiting") response.status = "waiting";
      if (failure === "malformed") response.output = { text: 42 };
      if (args[1] === "show") {
        if (failure === "wrongProvider")
          response.thread.providerInstanceId = "codex";
        if (failure === "laterRun") response.thread.latestRunId = "later";
        if (failure === "busy") response.thread.pendingRequestCount = 1;
      }
      return JSON.stringify(response);
    });
    const result = await review("concern", "patch", ask).catch((e) => e);
    expect(result).toBeInstanceOf(ProviderPaused);
    expect(result.message).not.toContain("private");
    expect(calls.filter((c) => c.args[1] === "start")).toHaveLength(1);
  }
});

function cappedCLI(
  role: "Codex" | "Claude",
  message: string,
  secondaryCapped = false
) {
  const { command, calls } = fakeCLI(role);
  let failed = "";
  let fallback = false;
  return {
    calls,
    async command(args: string[], input: string) {
      const response = JSON.parse(await command(args, input));
      if (args[1] === "show") {
        if (failed) {
          response.thread.status = "failed";
          response.error = failed;
        }
        return JSON.stringify(response);
      }
      if (args.includes("antigravity")) fallback = true;
      failed = fallback
        ? secondaryCapped
          ? "RESOURCE_EXHAUSTED"
          : ""
        : role === "Claude" || args[1] === "send"
          ? message
          : "";
      if (failed)
        return {
          exitCode: 1 as const,
          stdout: JSON.stringify({
            ...response,
            status: "failed",
            error: "diagnostic",
            output: undefined,
          }),
        };
      return JSON.stringify(response);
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
  const fallback = calls.find((c) => c.args.includes("antigravity"))!;
  expect(fallback.args).toContain("gemini-4-neon");
  expect(fallback.input).toEndWith("queue paths contents");
  expect((await propose("more files")).run.threadId).toBe(result.run.threadId);
  expect(calls.filter((c) => c.args[1] === "start")).toHaveLength(2);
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
    const starts = calls.filter((c) => c.args[1] === "start");
    expect(starts).toHaveLength(expected === "Claude" ? 1 : 2);
    if (starts.length === 2) expect(starts[1].input).toBe(starts[0].input);
    if (expected === "agy") expect(result.run.provider).toBe("agy");
    else {
      expect(result).toBeInstanceOf(ProviderPaused);
      expect(result.provider).toBe(expected === "paused" ? "agy" : "Claude");
    }
  }
});
