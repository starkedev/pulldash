import type { WorkflowRequest } from "../../../deploy/pulldash";
import { execFile } from "node:child_process";
import { Database } from "bun:sqlite";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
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

function invoke(args: string[]) {
  const { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME } = process.env;
  return new Promise<string>((resolve, reject) => {
    execFile(
      "t3",
      args,
      {
        env: { PATH, HOME, XDG_RUNTIME_DIR, T3CODE_HOME },
        timeout: 15000,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    ).stdin?.end();
  });
}

// Workflow show omits the agent turn ID. Read the local journal so a later
// turn on the same thread cannot be mistaken for this result.
export function workflowResult(
  db: Database,
  id: string,
  key: string,
  role: Primary
) {
  const row = db
    .query(
      `SELECT r.status, r.result_json, s.thread_id, s.turn_id, s.status AS step_status, s.attempts
    FROM workflow_runs r LEFT JOIN workflow_steps s ON s.run_id=r.run_id AND s.kind='agent' AND s.name=? AND s.environment_id IS NULL
    WHERE r.run_id=? AND r.workflow='pulldash' AND r.version=1 AND r.idempotency_key=?`
    )
    .get(role, id, key) as {
    status: string;
    result_json: string;
    thread_id: string;
    turn_id: string;
    step_status: string;
    attempts: number;
  } | null;
  if (row && ["running", "waiting"].includes(row.status)) return;
  if (
    row?.status !== "completed" ||
    row.attempts !== 1 ||
    !row.thread_id?.startsWith("workflow:")
  )
    throw new Error("Invalid workflow");
  const { output, failed } = JSON.parse(row.result_json);
  if (row.step_status !== (failed === true ? "failed" : "completed"))
    throw new Error("Invalid step");
  return {
    threadId: row.thread_id,
    runId: row.turn_id,
    failed: failed === true,
    output,
  };
}

const workflow = {
  async show(id: string) {
    return JSON.parse(
      await invoke(["thread", "show", id, "--messages", "0", "--json"])
    );
  },
  async turn(request: WorkflowRequest) {
    const key = crypto.randomUUID();
    const dir = join(homedir(), ".local/state/pulldash/requests");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, key);
    await writeFile(file, JSON.stringify(request), { flag: "wx", mode: 0o600 });
    try {
      using db = new Database(
        join(
          process.env.T3CODE_HOME || join(homedir(), ".t3"),
          "userdata/statev2.sqlite"
        ),
        { readonly: true }
      );
      const { run } = JSON.parse(
        await invoke([
          "workflow",
          "start",
          "pulldash",
          "--key",
          key,
          "--input",
          JSON.stringify({ key }),
          "--json",
        ])
      );
      if (!validId(run.runId)) throw new Error("Missing workflow ID");
      const deadline = Date.now() + 600000;
      while (Date.now() < deadline) {
        const result = workflowResult(db, run.runId, key, request.role);
        if (result) return result;
        await delay(500);
      }
      throw new Error("Workflow timed out");
    } finally {
      await unlink(file);
    }
  },
};

export function session<P extends Primary>(
  role: P,
  project = process.env.PULLDASH_AGENT_T3_PROJECT,
  command = workflow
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
    const { thread, error } = await command.show(run.threadId);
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
        const { threadId, runId, output, failed } = await command.turn({
          project,
          role,
          instanceId: instance.id,
          model,
          prompt,
          threadId: previous?.threadId,
        });
        if (
          !validId(threadId) ||
          !validId(runId) ||
          (previous &&
            (threadId !== previous.threadId || runId === previous.runId))
        )
          throw new ProviderPaused(provider);
        const run: Run<P | "agy"> = { provider, threadId, runId };
        if (failed) {
          if (provider === "agy") throw new ProviderPaused(provider);
          await verify(run, model, true);
          provider = "agy";
          previous = undefined;
          prompt = restart?.() ?? prompt;
          continue;
        }
        if (!output || typeof output !== "object")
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
