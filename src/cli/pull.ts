#!/usr/bin/env -S bun --no-env-file
import { parseArgs } from "node:util";

const help = `pull · Review pull requests with a Pull token

  list [--mine]
  show|checks|files|diff PR
  comments PR [--unresolved]
  comment PR [--file PATH --line N] [--body TEXT]
  reply PR COMMENT_ID [--body TEXT]
  resolve|reopen PR COMMENT_ID
  review submit PR                 Read [{file,line,body}] JSON from stdin
  review request PR --reviewer LOGIN
  review run PR [--incremental] [--publish]
  review show PR REVIEW_ID
  queue list PR
  queue add|remove PR --reply REPLY_ID
  fix PR --dry-run [--baseline SHA]
  fix PR --preview PREVIEW
  jobs [watch] PR
  jobs resume PR JOB_ID [--pause-id ID]
  jobs retry PR JOB_ID

PR is REPO NUMBER, OWNER/REPO NUMBER or a Pull URL.
Use --json for structured output. Comment bodies default to stdin.
Writes accept --head SHA and --request-id ID. Reuse both on retry.
Inline comments and review submit require --head, the commit you read.
Set PULL_ORIGIN and PULL_TOKEN, optionally PULL_PUBLIC_ORIGIN and PULL_OWNER.
Incremental review falls back to a full review without a valid baseline.
Comments display “Pull agent”. Only --publish posts review run findings.`;

class Usage extends Error {}

function check(
  ok: unknown,
  message = "Invalid arguments. See pull --help."
): asserts ok {
  if (!ok) throw new Usage(message);
}

const flags: Record<string, string[]> = {
  list: ["mine"],
  show: [],
  checks: [],
  files: [],
  diff: [],
  comments: ["unresolved"],
  comment: ["file", "line", "body"],
  reply: ["body"],
  resolve: [],
  reopen: [],
  "review-submit": [],
  "review-request": ["reviewer"],
  "review-run": ["incremental", "publish"],
  "review-show": [],
  "queue-list": [],
  "queue-add": ["reply"],
  "queue-remove": ["reply"],
  "fix-preview": ["dry-run", "baseline"],
  fix: ["preview"],
  jobs: [],
  "jobs-watch": [],
  "jobs-resume": ["pause-id"],
  "jobs-retry": [],
};
const reads = new Set([
  "list",
  "show",
  "checks",
  "files",
  "diff",
  "comments",
  "review-show",
  "queue-list",
  "fix-preview",
  "jobs",
  "jobs-watch",
]);
const booleans = [
  "mine",
  "unresolved",
  "incremental",
  "publish",
  "dry-run",
  "json",
];

function integer(value: string) {
  check(
    /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)),
    "Expected a positive numeric ID or line."
  );
  return Number(value);
}

function httpsOrigin(value: string, name: string) {
  const url = URL.parse(value);
  check(
    url?.protocol === "https:" && url.origin === value,
    name + " must be an HTTPS origin without a trailing slash."
  );
  return value;
}

function target(args: string[], origins: string[], owner: string) {
  let repo = args.shift() ?? "";
  let pr;
  if (repo.startsWith("https://")) {
    const url = URL.parse(repo);
    check(
      url &&
        origins.includes(url.origin) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !/[\\%]/.test(repo) &&
        !/\/\.{1,2}\//.test(repo),
      "Expected a Pull URL on PULL_ORIGIN or PULL_PUBLIC_ORIGIN."
    );
    const parts = url.pathname.slice(1).replace(/\/$/, "").split("/");
    pr = parts.pop();
    if (parts.length === 3 && parts[2] === "pull") parts.pop();
    repo = parts.join("/");
  } else pr = args.shift();
  if (!repo.includes("/")) repo = owner + "/" + repo;
  check(
    /^[A-Za-z0-9-]+\/[\w.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo),
    "Invalid repository."
  );
  return "/repos/" + repo + "/pulls/" + integer(pr ?? "") + "/";
}

async function bounded(
  stream: ReadableStream<Uint8Array> | null,
  limit: number
) {
  check(stream, "Missing input or response body.");
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    if (chunk.byteLength > limit) await reader.cancel();
    limit -= chunk.byteLength;
    check(limit >= 0, "Input or response too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function safe(s: string) {
  return s.replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    ""
  );
}

function render(data: unknown, indent = ""): string {
  if (data === null || typeof data !== "object") return String(data);
  const lines = Object.entries(data).map(([key, value]) => {
    const label = Array.isArray(data) ? "-" : key + ":";
    const nested = value !== null && typeof value === "object";
    return (
      indent + label + (nested ? "\n" : " ") + render(value, indent + "  ")
    );
  });
  return lines.join("\n") || indent + "(none)";
}

export async function main(
  args: string[],
  io = {
    env: process.env as Record<string, string | undefined>,
    send: (request: Request) => fetch(request),
    stdin: (): ReadableStream<Uint8Array> | null =>
      process.stdin.isTTY ? null : Bun.stdin.stream(),
    out: (line: string) => console.log(line),
    err: (line: string) => console.error(line),
  }
) {
  const token = io.env.PULL_TOKEN ?? "";
  const clean = (message: string) =>
    safe(token ? message.replaceAll(token, "[redacted]") : message);
  try {
    if (
      !args.length ||
      (args.length === 1 && ["--help", "-h", "help"].includes(args[0]))
    ) {
      io.out(help);
      return 0;
    }
    let command = args[0];
    let start = 1;
    if (
      ["review", "queue"].includes(command) ||
      (command === "jobs" && ["watch", "resume", "retry"].includes(args[1]))
    ) {
      command += "-" + args[1];
      start++;
    } else check(!command.includes("-"));
    if (command === "fix" && args.includes("--dry-run"))
      command = "fix-preview";
    check(Object.hasOwn(flags, command));
    const write = !reads.has(command);
    const names = [
      ...flags[command],
      "json",
      ...(write ? ["head", "request-id"] : []),
    ];
    let parsed;
    try {
      parsed = parseArgs({
        args: args.slice(start),
        allowPositionals: true,
        tokens: true,
        options: Object.fromEntries(
          names.map((k) => [
            k,
            { type: booleans.includes(k) ? "boolean" : "string" },
          ])
        ),
      });
    } catch {
      throw new Usage("Invalid options. See pull --help.");
    }
    const { values: v, positionals: pos, tokens } = parsed;
    check(
      tokens.filter((t) => t.kind === "option").length === Object.keys(v).length
    );
    const opt = (key: string) => String(v[key] ?? "");
    check(
      io.env.PULL_ORIGIN,
      "Set PULL_ORIGIN to your Pull server, for example https://pull.example.org."
    );
    // Only this origin receives the token. The public origin is for links.
    const origin = httpsOrigin(io.env.PULL_ORIGIN, "PULL_ORIGIN");
    const origins = [origin];
    if (io.env.PULL_PUBLIC_ORIGIN)
      origins.push(
        httpsOrigin(io.env.PULL_PUBLIC_ORIGIN, "PULL_PUBLIC_ORIGIN")
      );
    check(/^[\w-]{32,256}$/.test(token), "Set PULL_TOKEN.");
    const path =
      command === "list"
        ? "/pulls"
        : target(pos, origins, io.env.PULL_OWNER ?? "starkedev");
    const data: Record<string, unknown> = {};
    const query = new URLSearchParams();
    if ("baseline" in v) {
      check(
        /^[a-f0-9]{40}$/.test(opt("baseline")),
        "Expected a full baseline SHA."
      );
      query.set("baseline", opt("baseline"));
    }
    if (v.mine) query.set("mine", "1");
    if (v.unresolved) query.set("unresolved", "1");
    if (["reply", "resolve", "reopen"].includes(command))
      data.id = integer(pos.shift() ?? "");
    if (["review-show", "jobs-resume", "jobs-retry"].includes(command)) {
      const id = pos.shift() ?? "";
      check(/^[\w-]{1,128}$/.test(id), "Expected a job or review ID.");
      if (command === "review-show") query.set("id", id);
      else data.id = id;
    }
    check(!pos.length);
    check(
      "head" in v ||
        !(command === "review-submit" || "file" in v || "line" in v),
      "Supply --head with the commit you reviewed. Run show before diff to read it."
    );
    if ("file" in v || "line" in v) {
      check(opt("file").trim(), "Supply --file and --line together.");
      data.file = v.file;
      data.line = integer(opt("line"));
    }
    if (command === "comment" || command === "reply") {
      const body = "body" in v ? opt("body") : await bounded(io.stdin(), 65536);
      check(body.trim(), "Supply --body or pipe a comment on stdin.");
      data.body = body;
    }
    if (command === "review-submit") {
      const raw = await bounded(io.stdin(), 262144);
      try {
        data.comments = JSON.parse(raw);
      } catch {
        throw new Usage("Expected JSON review comments on stdin.");
      }
      check(
        Array.isArray(data.comments) &&
          data.comments.length > 0 &&
          data.comments.every(
            (c) =>
              c &&
              typeof c.body === "string" &&
              c.body.trim() &&
              typeof c.file === "string" &&
              c.file &&
              Number.isSafeInteger(c.line) &&
              c.line > 0 &&
              Object.keys(c).every((k) => ["body", "file", "line"].includes(k))
          ),
        "Supply a JSON array of {file,line,body}."
      );
    }
    if (command === "review-request") {
      check(opt("reviewer").trim(), "Supply --reviewer.");
      data.reviewer = v.reviewer;
    }
    if (command === "review-run") {
      data.incremental = !!v.incremental;
      data.publish = !!v.publish;
    }
    if (command === "queue-add" || command === "queue-remove")
      data.reply = integer(opt("reply"));
    if (command === "fix") {
      check(
        opt("preview").trim(),
        "Run fix --dry-run first and supply --preview."
      );
      data.preview = v.preview;
    }
    async function call(action: string, requestId?: string) {
      const headers = new Headers({
        Authorization: "Bearer " + token,
        Accept: "application/json",
      });
      if (requestId) {
        headers.set("Idempotency-Key", requestId);
        headers.set("Content-Type", "application/json");
      }
      const response = await io.send(
        new Request(origin + "/api/v1" + path + action, {
          headers,
          method: requestId ? "POST" : "GET",
          body: requestId ? JSON.stringify(data) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(60000),
        })
      );
      check(
        response.headers.get("content-type")?.includes("application/json"),
        "Expected JSON from Pull. Check the origin and access policy."
      );
      const result = JSON.parse(await bounded(response.body, 16 * 1024 * 1024));
      if (!response.ok)
        throw new Usage(
          "Pull " +
            response.status +
            " " +
            (typeof result?.error === "string"
              ? result.error.slice(0, 512)
              : "Request failed.")
        );
      return result;
    }
    let requestId;
    if (write) {
      requestId = "request-id" in v ? opt("request-id") : crypto.randomUUID();
      check(/^[\w-]{16,128}$/.test(requestId), "Invalid request ID.");
      data.head = "head" in v ? opt("head") : (await call("show")).head;
      check(
        typeof data.head === "string" && /^[a-f0-9]{40}$/.test(data.head),
        "Expected a full commit SHA."
      );
      if (command === "jobs-resume") {
        data.pauseId =
          "pause-id" in v
            ? opt("pause-id")
            : (await call("jobs")).jobs.find(
                (j: { id: string }) => j.id === data.id
              )?.pauseId;
        check(
          typeof data.pauseId === "string" &&
            /^[\w-]{1,128}$/.test(data.pauseId),
          "No current pause for this job."
        );
      }
      io.err(
        "For an identical retry keep --request-id " +
          requestId +
          " --head " +
          data.head +
          (data.pauseId ? " --pause-id " + data.pauseId : "")
      );
    }
    const action =
      command === "list" ? "" : command === "jobs-watch" ? "jobs" : command;
    function output(result: unknown) {
      io.out(
        v.json
          ? JSON.stringify(result).replaceAll(token, "[redacted]")
          : clean(render(result))
      );
    }
    if (command === "jobs-watch") {
      let previous = "";
      for (let poll = 0; poll < 300; poll++) {
        const result = await call("jobs");
        const snapshot = JSON.stringify(result);
        if (snapshot !== previous) output(result);
        previous = snapshot;
        if (
          !result.jobs.some(
            (job: { status: string }) => job.status === "running"
          )
        )
          return 0;
        await Bun.sleep(4000);
      }
      throw new Usage("Watch limit reached. Run jobs watch again.");
    }
    const result = await call(
      action + (query.size ? "?" + query : ""),
      requestId
    );
    output(result);
    return result?.partial || Object.keys(result?.errors ?? {}).length ? 1 : 0;
  } catch (error) {
    const message = clean(
      error instanceof Usage
        ? error.message
        : "Pull request failed. Check connectivity and response format."
    );
    io.err(
      args.includes("--json") ? JSON.stringify({ error: message }) : message
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(Bun.argv.slice(2));
