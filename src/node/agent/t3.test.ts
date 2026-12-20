import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { review, codex } from "./runner";
import { session, ProviderPaused } from "./t3";

function fakeCLI() {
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
    expect(schema.required).toEqual(
      providerInstanceId === "codex" ? ["read", "edits", "summary"] : ["text"]
    );
    const output =
      providerInstanceId === "codex"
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

test("caps, stale or mismatched T3 results stop without fallback or leaking diagnostics", async () => {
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
