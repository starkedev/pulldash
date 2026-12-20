import { test, expect } from "bun:test";
import { github } from "./github";

const head = "a".repeat(40);
const pull = {
  state: "open",
  number: 2,
  head: { sha: head },
  base: { sha: "b".repeat(40) },
  changed_files: 1,
  user: { login: "me" },
};
function fixture(draft = false, missing = false) {
  const writes: { url: string; body: any }[] = [];
  const send = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const { pathname, searchParams } = new URL(url);
    const body = JSON.parse(String(init.body ?? "null"));
    const page = searchParams.get("page");
    if (pathname === "/user") return Response.json({ login: "me" });
    if (pathname === "/graphql") {
      if (body.query.startsWith("mutation")) {
        writes.push({ url, body });
        const resolve = !body.query.includes("unresolveReviewThread");
        return Response.json({
          data: {
            [resolve ? "resolveReviewThread" : "unresolveReviewThread"]: {
              thread: { id: body.variables.id, isResolved: resolve },
            },
          },
        });
      }
      const next = body.variables.after == null;
      const reviewThreads = {
        nodes: next
          ? []
          : [
              {
                id: "T",
                isResolved: false,
                comments: { nodes: [{ id: "R" }] },
              },
            ],
        pageInfo: { hasNextPage: next, endCursor: "cursor" },
      };
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviews: { totalCount: draft ? 1 : 0 },
              reviewThreads,
            },
          },
        },
      });
    }
    if (init.method === "POST") {
      writes.push({ url, body });
      return Response.json({ id: 50 });
    }
    if (pathname.endsWith("/pulls/2")) return Response.json(pull);
    if (missing && pathname.endsWith("/pulls/2/comments"))
      return Response.json([]);
    if (pathname.endsWith("/pulls/2/comments"))
      return Response.json(
        page === "1"
          ? [
              { id: 1, node_id: "R", body: "root" },
              ...Array.from({ length: 99 }, (_, i) => ({
                id: i + 2,
                in_reply_to_id: 1,
              })),
            ]
          : [
              { id: 101, in_reply_to_id: 1, body: "last" },
              {
                id: 102,
                in_reply_to_id: 1,
                pull_request_review_id: 890,
                body: "draft",
              },
            ]
      );
    if (pathname.endsWith("/files"))
      return Response.json([{ filename: "x", patch: "@@ -0,0 +4 @@\n+abc" }]);
    if (pathname.endsWith("/reviews"))
      return Response.json([{ id: 890, state: "PENDING", body: "hidden" }]);
    return Response.json([]);
  };
  return {
    writes,
    run: (action: string, input: Record<string, unknown> = {}) =>
      github(
        "org/name",
        2,
        action,
        { head, author: "me", ...input },
        "fixture",
        send
      ),
  };
}

test("joins GraphQL resolution and REST replies across both page boundaries", async () => {
  const { run } = fixture();
  const data = await run("comments");
  expect(data.comments.at(-1)).toMatchObject({
    id: 101,
    root: 1,
    resolved: false,
    body: "last",
  });
  expect(data.reviews).toEqual([]);
});

test("writes target the PR, label every comment, and only submit COMMENT reviews", async () => {
  const { run, writes } = fixture();
  const inline = { body: "abc", file: "x", line: 4 };
  await run("comment", { body: "abc" });
  await run("reply", { id: 101, body: "abc" });
  await run("comment", inline);
  await run("review-submit", { comments: [inline], event: "APPROVE" });
  await run("review-submit", { comments: [], body: "abc" });
  await run("resolve", { id: 101 });
  await run("reopen", { id: 1 });
  await run("review-request", { reviewer: "sam" });
  expect(writes[0].url).toEndWith("/issues/2/comments");
  expect(writes[1].url).toEndWith("/pulls/2/comments/1/replies");
  for (const i of [0, 1, 2, 4])
    expect(writes[i].body.body).toBe("**Pull agent**\n\nabc");
  expect(writes[3].body).toEqual({
    event: "COMMENT",
    commit_id: head,
    comments: [
      { body: "**Pull agent**\n\nabc", line: 4, path: "x", side: "RIGHT" },
    ],
  });
  expect(writes[5].body.variables).toEqual({ id: "T" });
  expect(writes[6].body.variables).toEqual({ id: "T" });
  expect(writes[7].body).toEqual({ reviewers: ["sam"] });
});

test("stale heads, drafts, foreign IDs, wrong identity and off-diff lines fail before any write", async () => {
  const { run, writes } = fixture();
  await expect(run("resolve", { id: 300 })).rejects.toThrow(
    "Unknown PR comment"
  );
  await expect(run("comment", { body: "abc", head: "x" })).rejects.toThrow(
    "changed"
  );
  await expect(
    run("comment", { body: "abc", author: "other" })
  ).rejects.toThrow("mismatch");
  await expect(
    run("comment", { body: "abc", file: "x", line: 5 })
  ).rejects.toThrow("outside");
  expect(writes).toHaveLength(0);
  const pending = fixture(true);
  await expect(
    pending.run("review-submit", { body: "abc", comments: [] })
  ).rejects.toThrow("pending");
  expect(pending.writes).toHaveLength(0);
});

test("upstream errors and endless pages never leak partial results", async () => {
  await expect(
    github(
      "org/name",
      2,
      "show",
      {},
      "fixture",
      async () => new Response("private body", { status: 429 })
    )
  ).rejects.toThrow(/^GitHub rate limit$/);
  await expect(
    github("org/name", 0, "list", {}, "fixture", async () =>
      Response.json(Array(100).fill(pull))
    )
  ).rejects.toThrow("page limit");
});

test("published GraphQL roots cannot silently disappear from the comment list", async () => {
  await expect(fixture(false, true).run("comments")).rejects.toThrow(
    "Incomplete GitHub thread"
  );
});
