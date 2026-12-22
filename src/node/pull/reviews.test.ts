import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { review } from "../agent/runner";
import { reviews } from "./reviews";

const base = "a".repeat(40),
  first = "b".repeat(40),
  second = "c".repeat(40),
  third = "d".repeat(40);
const repo = "org/demo";
function setup() {
  const db = new Database(":memory:");
  const calls: string[] = [];
  const published: string[] = [];
  const state = {
    head: first,
    changed: false,
    invalid: false,
    missing: false,
    truncated: false,
  };
  const send = (async (url: string, options: RequestInit) => {
    expect(options.redirect).toBe("error");
    expect(options.method ?? "GET").toBe("GET");
    if (url.endsWith("pulls/1"))
      return Response.json({
        base: { sha: base },
        head: { sha: state.head },
        changed_files: 1,
      });
    const ancestor = url.split("compare/")[1].split("...")[0];
    if (state.missing && ancestor !== base)
      return new Response(null, { status: 404 });
    const parent = state.invalid ? base : ancestor;
    return Response.json({
      merge_base_commit: { sha: parent },
      files: [
        {
          filename: "a",
          patch: "@@ -1 +1 @@\n-old\n+" + parent,
          additions: state.truncated ? 2 : 1,
          deletions: 1,
        },
      ],
    });
  }) as unknown as typeof fetch;
  const service = reviews(
    db,
    "test",
    send,
    async (context, patch, __, mode) => {
      calls.push(mode + " " + patch);
      return review(
        context,
        patch,
        async (prompt) => {
          expect(prompt).toContain(
            mode === "full" ? "Full diff:" : "Incremental diff:"
          );
          return {
            output: { text: "Private result" },
            run: { provider: "Claude", threadId: "t", runId: "r" },
          };
        },
        mode
      );
    }
  );
  function start(publish = false) {
    let checked = false;
    return service.start(
      repo,
      1,
      "key",
      { head: state.head, incremental: true, publish },
      async (body) => {
        published.push(body);
      },
      async () => {
        if (checked && state.changed) return third;
        checked = true;
        return state.head;
      }
    );
  }
  async function finish(id: string) {
    await service.settle();
    return service.show(repo, 1, "key", id);
  }
  return { db, service, start, finish, calls, published, state };
}

test("private reviews fall back to full, then review the exact delta, with explicit publication", async () => {
  const { service, start, finish, calls, published, state } = setup();
  const { id } = start();
  expect(() => start()).toThrow("active");
  expect(await finish(id)).toMatchObject({
    status: "done",
    mode: "full",
    fallback: true,
    baseline: base,
    findings: "Private result",
  });
  expect(published).toEqual([]);
  expect(() => service.show(repo, 1, "another", id)).toThrow();
  expect(() => service.show(repo, 2, "key", id)).toThrow();
  expect(() => service.show("another/demo", 1, "key", id)).toThrow();
  state.head = second;
  expect(await finish(start(true).id)).toMatchObject({
    status: "done",
    mode: "incremental",
    baseline: first,
    published: true,
  });
  expect(published).toHaveLength(1);
  expect(calls).toEqual(
    [base, first].map(
      (sha, i) =>
        (i ? "incremental" : "full") +
        ' {"path":"a"}\n@@ -1 +1 @@\n-old\n+' +
        sha
    )
  );
  state.head = third;
  state.invalid = true;
  expect(await finish(start().id)).toMatchObject({
    status: "done",
    mode: "full",
    fallback: true,
    baseline: base,
  });
  state.missing = true;
  expect(await finish(start().id)).toMatchObject({
    status: "done",
    mode: "full",
    fallback: true,
    baseline: base,
  });
});
test("incomplete patches and moved heads cannot publish or advance the baseline", async () => {
  const { state, start, finish, calls, published } = setup();
  state.truncated = true;
  expect(await finish(start(true).id)).toMatchObject({ status: "failed" });
  expect(calls).toEqual([]);
  state.truncated = false;
  state.changed = true;
  expect(await finish(start(true).id)).toMatchObject({
    status: "failed",
    findings: "Private result",
  });
  expect(published).toEqual([]);
  state.changed = false;
  state.head = second;
  expect(await finish(start().id)).toMatchObject({
    mode: "full",
    fallback: true,
  });
});
test("restart marks interrupted reviews failed without replay", () => {
  const db = new Database(":memory:");
  reviews(db, "test");
  db.run(
    "INSERT INTO pull_reviews VALUES ('id','org/demo',1,'key',?,'running','{}')",
    [first]
  );
  expect(reviews(db, "test").show(repo, 1, "key", "id").status).toBe("failed");
});
