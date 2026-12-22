// T3 injects these globals while loading workflow definitions.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

declare const T3: any, Schema: any, Effect: any;

export type WorkflowRequest = {
  project: string;
  instanceId: string;
  model: string;
  threadId?: string;
  prompt: string;
  role: "Codex" | "Claude";
};

const edit = Schema.Struct({
  path: Schema.String,
  before: Schema.String,
  after: Schema.String,
});
const fix = Schema.Struct({
  read: Schema.Array(Schema.String),
  edits: Schema.Array(edit),
  summary: Schema.String,
  recording: Schema.String,
});
const review = Schema.Struct({ text: Schema.String });

T3.workflow(
  "pulldash",
  {
    version: 1,
    payload: Schema.Struct({ key: Schema.String }),
  },
  Effect.fn(function* ({ key }: { key: string }) {
    if (!/^[a-f0-9-]{36}$/.test(key))
      throw new Error("Invalid Pulldash request");
    // Journal the request so replay does not need the temporary file.
    const request: WorkflowRequest = yield* T3.step(
      "request",
      { returns: Schema.Json },
      Effect.promise(async () =>
        JSON.parse(
          await readFile(
            join(homedir(), ".local/state/pulldash/requests", key),
            "utf8"
          )
        )
      )
    );
    const { project, instanceId, model, threadId, role, prompt } = request;
    const result = yield* T3.agent.try(role, {
      ...(threadId
        ? { thread: { threadId } }
        : { project, model: { instanceId, model } }),
      brief: prompt,
      returns: role === "Codex" ? fix : review,
      timeout: "9 minutes",
    });
    return result.outcome === "done"
      ? { output: result.value }
      : { failed: true };
  })
);
