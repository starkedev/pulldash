import { execFile } from "node:child_process";
import { join } from "node:path";

type Primary = "Codex" | "Claude";
type Provider = Primary | "agy";
export type Run<P extends Provider> = {
  provider: P;
  threadId: string;
  runId: string;
};
export class ProviderPaused extends Error {
  constructor(readonly provider: Provider) {
    super(
      `${provider} paused. Check the T3 session and subscription limits before retrying.`
    );
  }
}

const instances = {
  agy: { id: "antigravity", model: "gemini-4-neon" },
  Codex: { id: "codex", model: "gpt-6.3-astra" },
  Claude: { id: "claudeAgent", model: "claude-opus-5-5" },
};
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w][\w:%.-]{0,255}$/.test(value);

// Keep this ordering and these error patterns aligned with Board's factory/quota.ts.
function capped(message: string): Provider | undefined {
  if (
    /\b(?:(?:Individual|Third-party) quota reached|RESOURCE_EXHAUSTED)\b/i.test(
      message
    )
  )
    return "agy";
  if (/\bClaude (?:usage|API rate) limit reached\b/i.test(message))
    return "Claude";
  if (/\bChatGPT usage limit was reached\b/i.test(message)) return "Codex";
}

type Result = string | { exitCode: 1; stdout: string };
function invoke(args: string[], input: string) {
  const { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME } = process.env;
  return new Promise<Result>((resolve, reject) => {
    const child = execFile(
      "t3",
      args,
      {
        env: { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME },
        timeout: args[1] === "show" ? 15000 : 600000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout) => {
        if (!error) resolve(stdout);
        else if (error.code === 1 && !error.killed && args[1] !== "show")
          resolve({ exitCode: 1, stdout });
        else reject(error);
      }
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

export function session<P extends Primary>(
  role: P,
  project = process.env.PULLDASH_AGENT_T3_PROJECT,
  command = invoke
) {
  let provider: P | "agy" = role;
  const primaryModel =
    process.env[`PULLDASH_AGENT_${role.toUpperCase()}_MODEL`] ||
    instances[role].model;
  if (
    !project ||
    !(project.startsWith("/") || validId(project)) ||
    !validId(primaryModel)
  )
    throw new ProviderPaused(provider);
  let previous: Run<P | "agy"> | undefined;

  async function verify(run: Run<P | "agy">, model: string, failed = false) {
    const shown = await command(
      ["thread", "show", run.threadId, "--messages", "0", "--json"],
      ""
    );
    if (typeof shown !== "string") throw new ProviderPaused(provider);
    const { thread, error } = JSON.parse(shown);
    if (
      thread.threadId !== run.threadId ||
      thread.latestRunId !== run.runId ||
      thread.providerInstanceId !== instances[run.provider].id ||
      thread.model !== model ||
      thread.pendingRequestCount ||
      thread.pendingBackgroundTasks?.length ||
      (failed
        ? thread.status !== "failed" ||
          typeof error !== "string" ||
          capped(error) !== run.provider
        : error || !["completed", "idle"].includes(thread.status))
    )
      throw new ProviderPaused(provider);
  }

  return async (prompt: string, restart?: () => string) => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const instance = instances[provider];
        const model = provider === "agy" ? instance.model : primaryModel;
        if (previous) await verify(previous, model);
        const args = previous
          ? ["thread", "send", previous.threadId, "-"]
          : [
              "thread",
              "start",
              project,
              "-",
              "--title",
              "Pulldash " + provider,
              "--provider",
              instance.id,
              "--model",
              model,
            ];
        const response = await command(
          [
            ...args,
            "--output-schema",
            join(
              import.meta.dir,
              role === "Codex" ? "fix.schema.json" : "review.schema.json"
            ),
            "--wait",
            "--json",
          ],
          prompt
        );
        const failed = typeof response !== "string";
        const { threadId, runId, status, output, error } = JSON.parse(
          failed ? response.stdout : response
        );
        if (
          !validId(threadId) ||
          !validId(runId) ||
          (previous &&
            (threadId !== previous.threadId || runId === previous.runId))
        )
          throw new ProviderPaused(provider);
        const run: Run<P | "agy"> = { provider, threadId, runId };
        if (failed) {
          if (status !== "failed" || provider === "agy")
            throw new ProviderPaused(provider);
          await verify(run, model, true);
          provider = "agy";
          previous = undefined;
          prompt = restart?.() ?? prompt;
          continue;
        }
        if (
          status !== "completed" ||
          error ||
          !output ||
          typeof output !== "object"
        )
          throw new ProviderPaused(provider);
        await verify(run, model);
        previous = run;
        return { output, run };
      }
    } catch {
      // Do not expose prompts, CLI diagnostics or account information.
    }
    throw new ProviderPaused(provider);
  };
}
