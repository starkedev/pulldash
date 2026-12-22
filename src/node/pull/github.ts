import { published } from "./published";
type Send = (url: string, init: RequestInit) => Promise<Response>;
type Args = Record<string, unknown>;

export const agentHeading = "**Pull agent**";

function check(
  condition: unknown,
  message = "Incomplete GitHub response"
): asserts condition {
  if (!condition) throw new Error(message);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function label(body: unknown) {
  check(
    typeof body === "string" && body.trim() && body.length <= 65000,
    "Invalid comment body"
  );
  return agentHeading + "\n\n" + body;
}

function summary(item: any) {
  check(
    positive(item.number) &&
      /^[a-f0-9]{40}$/.test(item.head.sha) &&
      /^[a-f0-9]{40}$/.test(item.base.sha)
  );
  return {
    pr: item.number,
    title: item.title,
    author: item.user?.login,
    state: item.state,
    draft: item.draft,
    head: item.head.sha,
    base: item.base.sha,
  };
}

// Only use fixed routes. Never follow a pagination URL or a redirect with the service token.
export async function github(
  repo: string,
  pr: number,
  action: string,
  input: Args,
  token: string,
  send: Send = fetch
): Promise<any> {
  check(
    /^[\w-]+\/[\w.-]+$/.test(repo) &&
      ![".", ".."].includes(repo.split("/")[1]) &&
      token &&
      (action === "list" ? pr === 0 : positive(pr)),
    "Invalid GitHub target"
  );
  const root = "/repos/" + repo;
  const path = root + "/pulls/" + pr;
  let remaining = 16 * 1024 * 1024;
  const signal = AbortSignal.timeout(30000);
  async function request(route: string, body?: unknown, diff = false) {
    try {
      const response = await send("https://api.github.com" + route, {
        method: body ? "POST" : "GET",
        redirect: "error",
        signal,
        headers: {
          Authorization: "Bearer " + token,
          "User-Agent": "pull-cli",
          Accept: diff
            ? "application/vnd.github.diff"
            : "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        void response.body?.cancel();
        throw new Error(
          response.status === 429 ||
            response.headers.get("x-ratelimit-remaining") === "0"
            ? "GitHub rate limit"
            : "GitHub HTTP " + response.status
        );
      }
      const reader = response.body?.getReader();
      check(reader);
      const chunks: Uint8Array[] = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        remaining -= value.byteLength;
        if (remaining < 0) {
          void reader.cancel();
          throw new Error("GitHub response too large");
        }
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString();
      return diff ? text : JSON.parse(text);
    } catch (e) {
      if (
        e instanceof Error &&
        /^GitHub (HTTP \d{3}|rate limit|response too large)$/.test(e.message)
      )
        throw e;
      throw new Error("GitHub request failed");
    }
  }
  async function pages(route: string, checks = false) {
    const rows = [];
    for (let page = 1; page <= 30; page++) {
      const data = await request(
        route + (route.includes("?") ? "&" : "?") + "per_page=100&page=" + page
      );
      const items = checks ? data.check_runs : data;
      check(Array.isArray(items));
      rows.push(...items);
      if (items.length < 100 || (page === 30 && route === path + "/files")) {
        if (checks) check(rows.length === data.total_count);
        return rows;
      }
    }
    throw new Error("GitHub page limit");
  }
  async function graph(query: string, variables: Args) {
    const result = await request("/graphql", { query, variables });
    check(result?.data && !result.errors, "GitHub GraphQL failed");
    return result.data;
  }
  const [owner, name] = repo.split("/");
  const target = { owner, name, pr };
  async function threads(reviews: { id: number; state: string }[]) {
    // REST returns all replies as a flat, paginated list. GraphQL supplies the
    // thread ID and resolution by root node ID, even for very long threads.
    const roots = new Map<string, { thread: string; resolved: boolean }>();
    let after = null;
    for (let page = 0; page < 30; page++) {
      const data = await graph(
        `query($owner:String!,$name:String!,$pr:Int!,$after:String){
        repository(owner:$owner,name:$name){pullRequest(number:$pr){
          reviewThreads(first:100,after:$after){
            nodes{id isResolved comments(first:1){nodes{id state}}}
            pageInfo{hasNextPage endCursor}
          }
        }}
      }`,
        { ...target, after }
      );
      const { nodes, pageInfo } = data.repository.pullRequest.reviewThreads;
      for (const node of nodes) {
        if (node.comments.nodes[0]?.state === "PENDING") continue;
        const id = node.comments.nodes[0]?.id;
        check(
          id &&
            node.id &&
            typeof node.isResolved === "boolean" &&
            !roots.has(id)
        );
        roots.set(id, { thread: node.id, resolved: node.isResolved });
      }
      if (pageInfo.hasNextPage === false) break;
      check(
        page < 29 && pageInfo.endCursor && pageInfo.endCursor !== after,
        "GitHub thread page limit"
      );
      after = pageInfo.endCursor;
    }
    const rows = published(await pages(path + "/comments"), reviews);
    const present = new Set(
      rows.filter((c) => !c.in_reply_to_id).map((c) => c.node_id)
    );
    for (const root of roots.keys())
      check(present.has(root), "Incomplete GitHub thread");
    const byId = new Map(rows.map((c) => [c.id, c]));
    return rows.map((c) => {
      const root = c.in_reply_to_id ?? c.id;
      const state = roots.get(byId.get(root)?.node_id);
      check(
        positive(c.id) && positive(root) && state,
        "Incomplete GitHub thread"
      );
      return {
        id: c.id,
        root,
        ...state,
        body: c.body,
        author: c.user?.login,
        path: c.path,
        line: c.line,
        updatedAt: c.updated_at,
      };
    });
  }
  async function show() {
    const item = await request(path);
    check(item.number === pr);
    return {
      ...summary(item),
      repo,
      body: item.body,
      changedFiles: item.changed_files,
    };
  }
  async function files() {
    const info = await show();
    const rows = await pages(path + "/files");
    check(rows.length === info.changedFiles, "Incomplete GitHub file list");
    return rows;
  }
  switch (action) {
    case "list": {
      const pulls = (await pages(root + "/pulls")).map(summary);
      return {
        repo,
        pulls: input.mine
          ? pulls.filter((p) => p.author === input.author)
          : pulls,
      };
    }
    case "show":
      return show();
    case "files":
      return {
        files: (await files()).map((f) => ({
          path: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          previous: f.previous_filename,
        })),
      };
    case "diff":
      return { diff: await request(path, undefined, true) };
    case "checks": {
      const { head } = await show();
      const commits = root + "/commits/" + head;
      const checks = (await pages(commits + "/check-runs", true)).map((c) => ({
        name: c.name,
        status: c.status,
        conclusion: c.conclusion,
      }));
      const statuses = (await pages(commits + "/statuses")).map((c) => ({
        name: c.context,
        status: c.state,
      }));
      return { head, checks, statuses };
    }
    case "comments": {
      const reviewRows = await pages(path + "/reviews");
      const all = await threads(reviewRows);
      const comments = all.filter((c) => !input.unresolved || !c.resolved);
      if (input.unresolved) return { comments };
      const conversation = (
        await pages(root + "/issues/" + pr + "/comments")
      ).map((c) => ({
        id: c.id,
        body: c.body,
        author: c.user?.login,
        updatedAt: c.updated_at,
      }));
      const reviews = reviewRows
        .filter((r) => r.state !== "PENDING")
        .map((r) => ({
          id: r.id,
          author: r.user?.login,
          state: r.state,
          body: r.body,
          head: r.commit_id,
        }));
      return { comments, conversation, reviews };
    }
  }

  check(
    typeof input.author === "string" &&
      input.author &&
      (await request("/user")).login === input.author,
    "GitHub writer mismatch"
  );
  async function guard() {
    const info = await show();
    check(
      info.head === input.head && info.state === "open",
      "PR changed or closed"
    );
  }
  async function post(route: string, payload: Args) {
    await guard();
    const result = await request(route, payload);
    check(positive(result.id));
    return { id: result.id };
  }
  async function noDraft() {
    const pending = await graph(
      `query($owner:String!,$name:String!,$pr:Int!){
    repository(owner:$owner,name:$name){pullRequest(number:$pr){reviews(first:1,states:[PENDING]){totalCount}}}
  }`,
      target
    );
    check(
      pending.repository.pullRequest.reviews.totalCount === 0,
      "Existing pending review"
    );
  }
  if (action === "review-request") {
    check(
      typeof input.reviewer === "string" &&
        /^[a-zA-Z0-9-]{1,39}$/.test(input.reviewer),
      "Invalid reviewer"
    );
    return post(path + "/requested_reviewers", { reviewers: [input.reviewer] });
  }
  if (["reply", "resolve", "reopen"].includes(action)) {
    const comment = (await threads(await pages(path + "/reviews"))).find(
      (c) => c.id === input.id
    );
    check(comment, "Unknown PR comment");
    if (action === "reply") {
      await noDraft();
      return post(path + "/comments/" + comment.root + "/replies", {
        body: label(input.body),
      });
    }
    const field =
      action === "resolve" ? "resolveReviewThread" : "unresolveReviewThread";
    await guard();
    const data = await graph(
      `mutation($id:ID!){${field}(input:{threadId:$id}){thread{id isResolved}}}`,
      { id: comment.thread }
    );
    const result = data[field].thread;
    check(
      result.id === comment.thread &&
        result.isResolved === (action === "resolve")
    );
    return { id: comment.id, resolved: result.isResolved };
  }
  check(
    action === "comment" || action === "review-submit",
    "Invalid GitHub action"
  );
  if (
    action === "comment" &&
    input.file === undefined &&
    input.line === undefined
  ) {
    return post(root + "/issues/" + pr + "/comments", {
      body: label(input.body),
    });
  }

  await noDraft();
  const selected = action === "comment" ? [input] : input.comments;
  check(
    Array.isArray(selected) && selected.length <= 50,
    "Invalid review group"
  );
  if (!selected.length)
    return post(path + "/reviews", {
      event: "COMMENT",
      commit_id: input.head,
      body: label(input.body),
    });
  const changed = await files();
  const comments = selected.map((c: Args) => {
    check(
      c && typeof c.file === "string" && positive(c.line),
      "Invalid inline comment"
    );
    const patch = changed.find((f) => f.filename === c.file)?.patch;
    const line = c.line;
    check(
      typeof patch === "string" &&
        [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].some(
          ([, start, count]) =>
            line >= Number(start) && line < Number(start) + Number(count ?? 1)
        ),
      "Line outside current diff"
    );
    return { body: label(c.body), path: c.file, line, side: "RIGHT" };
  });
  if (action === "comment")
    return post(path + "/comments", { commit_id: input.head, ...comments[0] });
  return post(path + "/reviews", {
    commit_id: input.head,
    event: "COMMENT",
    comments,
    ...(input.body === undefined ? {} : { body: label(input.body) }),
  });
}
