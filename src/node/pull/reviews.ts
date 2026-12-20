import type { Database } from "bun:sqlite";
import { review } from "../agent/runner";

type Mode = "full" | "incremental";
type Result = {
  id: string;
  head: string;
  status: "running" | "done" | "failed";
  baseline?: string;
  mode?: Mode;
  fallback?: boolean;
  findings?: string;
  published?: boolean;
  error?: string;
};

const sha = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{40}$/.test(v);

class ReviewError extends Error {}

async function read(response: Response) {
  if (!response.ok || !response.body)
    throw new ReviewError("Review data unavailable.");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    bytes += chunk.byteLength;
    if (bytes > 2 * 1024 * 1024) {
      await reader.cancel();
      throw new ReviewError("Review data too large.");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

// Compare returns files only on page one and silently stops at 300.
// Never treat missing patches or truncated line counts as reviewed code.
function patches(files: unknown, expected?: number) {
  const incomplete = new ReviewError("Incomplete or unsupported review diff.");
  if (
    !Array.isArray(files) ||
    files.length >= 300 ||
    (expected !== undefined && expected !== files.length)
  )
    throw incomplete;
  return files
    .map((f) => {
      if (
        !f ||
        typeof f.filename !== "string" ||
        typeof f.patch !== "string" ||
        !f.patch.startsWith("@@")
      )
        throw incomplete;
      const lines: string[] = f.patch.split("\n");
      if (
        lines.filter((l) => l.startsWith("+")).length !== f.additions ||
        lines.filter((l) => l.startsWith("-")).length !== f.deletions
      )
        throw incomplete;
      return (
        JSON.stringify({
          path: f.filename,
          previous: f.previous_filename,
          status: f.status,
        }) +
        "\n" +
        f.patch
      );
    })
    .join("\n");
}

// One instance per worker database. A restart must never replay publication.
export function reviews(
  db: Database,
  token: string,
  send: typeof fetch = fetch,
  run = review
) {
  db.run(`CREATE TABLE IF NOT EXISTS pull_reviews (
    id TEXT PRIMARY KEY, repo TEXT, pr INTEGER, principal TEXT, head TEXT, status TEXT, result TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS active_pull_review ON pull_reviews(repo,pr) WHERE status='running';
    UPDATE pull_reviews SET status='failed', result=json_set(result, '$.status','failed','$.error','Review interrupted. Check publication before retrying.') WHERE status='running';`);
  const pending = new Set<Promise<void>>();

  function show(
    repo: string,
    pr: number,
    principal: string,
    id: string
  ): Result {
    const row = db
      .query<
        { result: string },
        [string, number, string, string]
      >("SELECT result FROM pull_reviews WHERE repo=? AND pr=? AND principal=? AND id=?")
      .get(repo, pr, principal, id);
    if (!row) throw new Error("Review unavailable.");
    return JSON.parse(row.result);
  }

  function start(
    repo: string,
    pr: number,
    principal: string,
    input: Record<string, unknown>,
    publish: (body: string) => Promise<void>,
    verify: () => Promise<string>
  ) {
    const { head, incremental = false, publish: requested = false } = input;
    if (
      !sha(head) ||
      typeof incremental !== "boolean" ||
      typeof requested !== "boolean" ||
      !token
    )
      throw new Error("Invalid review request.");
    const id = crypto.randomUUID();
    const result: Result = { id, head, status: "running" };
    const inserted = db.run(
      "INSERT OR IGNORE INTO pull_reviews VALUES (?,?,?,?,?,?,?)",
      [id, repo, pr, principal, head, result.status, JSON.stringify(result)]
    );
    if (!inserted.changes) throw new Error("Review already active.");
    function save() {
      db.run("UPDATE pull_reviews SET status=?,result=? WHERE id=?", [
        result.status,
        JSON.stringify(result),
        id,
      ]);
    }
    async function get(path: string, optional = false) {
      const response = await send(
        "https://api.github.com/repos/" + repo + "/" + path,
        {
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + token,
            Accept: "application/vnd.github+json",
            "User-Agent": "pulldash-review",
          },
        }
      );
      if (optional && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      return read(response);
    }
    async function current() {
      if ((await verify()) !== head)
        throw new ReviewError("PR moved. Start another review.");
    }
    async function execute() {
      const previous =
        incremental === true &&
        db
          .query<
            { head: string },
            [string, number, string]
          >("SELECT head FROM pull_reviews WHERE repo=? AND pr=? AND principal=? AND status='done' ORDER BY rowid DESC LIMIT 1")
          .get(repo, pr, principal);
      const compare = (base: string, optional = false) =>
        get("compare/" + base + "..." + head + "?per_page=1", optional);
      let comparison = previous && (await compare(previous.head, true));
      let count: number | undefined;
      if (previous && comparison?.merge_base_commit?.sha === previous.head) {
        result.mode = "incremental";
      } else {
        result.mode = "full";
        result.fallback = incremental === true;
        const pull = await get("pulls/" + pr);
        if (
          pull.head?.sha !== head ||
          !sha(pull.base?.sha) ||
          !Number.isSafeInteger(pull.changed_files)
        )
          throw new ReviewError("Invalid or changed PR.");
        count = pull.changed_files;
        comparison = await compare(pull.base.sha);
      }
      if (!sha(comparison?.merge_base_commit?.sha))
        throw new ReviewError("Missing merge base.");
      result.baseline = comparison.merge_base_commit.sha;
      const patch = patches(comparison.files, count);
      await current();
      if (patch) {
        const output = await run(
          result.baseline + " → " + head,
          patch,
          undefined,
          result.mode
        );
        if (
          !output.run.runId ||
          !output.run.threadId ||
          !["Claude", "agy"].includes(output.run.provider)
        )
          throw new ReviewError("Unverified review.");
        result.findings = output.text;
      } else result.findings = "No changes to review.";
      save();
      await current();
      if (requested) {
        try {
          await publish(
            result.mode + " review of " + head + "\n\n" + result.findings
          );
          result.published = true;
        } catch {
          throw new ReviewError(
            "Publication unconfirmed. Check the PR before retrying."
          );
        }
      } else result.published = false;
      result.status = "done";
    }
    const task = execute()
      .catch((error) => {
        result.status = "failed";
        result.error =
          error instanceof ReviewError ? error.message : "Review unavailable.";
      })
      .finally(() => {
        pending.delete(task);
        save();
      });
    pending.add(task);
    return { id, head, status: "running" };
  }
  return { start, show, settle: () => Promise.all([...pending]) };
}
