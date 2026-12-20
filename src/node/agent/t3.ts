import { execFile } from "node:child_process";
import { join } from "node:path";

type Provider = "Codex" | "Claude";
export type Run<P extends Provider> = {
  provider: P;
  threadId: string;
  runId: string;
};
export class ProviderPaused extends Error {
  constructor(provider: Provider) {
    super(
      `${provider} paused. Check the T3 session and subscription limits before retrying.`
    );
  }
}

const instances = {
  Codex: { id: "codex", model: "gpt-6.3-astra" },
  Claude: { id: "claudeAgent", model: "claude-opus-5-5" },
};
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w][\w:%.-]{0,255}$/.test(value);

function invoke(args: string[], input: string) {
  const { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME } = process.env;
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "t3",
      args,
      {
        env: { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME },
        timeout: args[1] === "show" ? 15000 : 600000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(input);
  });
}

export function session<P extends Provider>(
  provider: P,
  project = process.env.PULLDASH_AGENT_T3_PROJECT,
  command = invoke
) {
  const instance = instances[provider];
  const model =
    process.env[`PULLDASH_AGENT_${provider.toUpperCase()}_MODEL`] ||
    instance.model;
  if (
    !project ||
    !(project.startsWith("/") || validId(project)) ||
    !validId(model)
  )
    throw new ProviderPaused(provider);
  let previous: Run<P> | undefined;

  async function verify(run: Run<P>) {
    const { thread, error } = JSON.parse(
      await command(
        ["thread", "show", run.threadId, "--messages", "0", "--json"],
        ""
      )
    );
    if (
      error ||
      thread.threadId !== run.threadId ||
      thread.latestRunId !== run.runId ||
      thread.providerInstanceId !== instance.id ||
      thread.model !== model ||
      !["completed", "idle"].includes(thread.status) ||
      thread.pendingRequestCount ||
      thread.pendingBackgroundTasks?.length
    )
      throw new ProviderPaused(provider);
  }

  return async (prompt: string) => {
    try {
      // A continuation must still belong to the same completed turn.
      if (previous) await verify(previous);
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
      const result = JSON.parse(
        await command(
          [
            ...args,
            "--output-schema",
            join(
              import.meta.dir,
              provider === "Codex" ? "fix.schema.json" : "review.schema.json"
            ),
            "--wait",
            "--json",
          ],
          prompt
        )
      );
      const { threadId, runId, status, output } = result;
      if (
        status !== "completed" ||
        result.error ||
        !validId(threadId) ||
        !validId(runId) ||
        (previous &&
          (threadId !== previous.threadId || runId === previous.runId)) ||
        !output ||
        typeof output !== "object"
      )
        throw new ProviderPaused(provider);
      const run = { provider, threadId, runId };
      await verify(run);
      previous = run;
      return { output, run };
    } catch {
      // Never expose prompts, T3 diagnostic output or account details in the job.
      throw new ProviderPaused(provider);
    }
  };
}
