import { test, expect } from "bun:test";
import { ALL_REPOS_KEY } from "./filter-config";
import {
  buildScopedRepoSearchQuery,
  buildScopedSearchQueries,
  filtersInScope,
  isPRInAllowedOrgs,
  isRepoInAllowedOrgs,
  resolveServerScope,
  showPRListSkeleton,
} from "./org-scope";

test("isRepoInAllowedOrgs matches owner case-insensitively and allows all when unscoped", () => {
  expect(isRepoInAllowedOrgs("anyone/repo", [])).toBe(true);
  expect(isRepoInAllowedOrgs("acme/app", ["acme"])).toBe(true);
  expect(isRepoInAllowedOrgs("ACME/app", ["acme"])).toBe(true);
  expect(isRepoInAllowedOrgs("other/app", ["acme"])).toBe(false);
});

test("isPRInAllowedOrgs hides a PR whose repository_url can't be parsed when scoped", () => {
  const url = "https://api.github.com/repos/ACME/app";
  expect(isPRInAllowedOrgs(url, ["acme"])).toBe(true);
  expect(isPRInAllowedOrgs(url, ["beta"])).toBe(false);
  expect(isPRInAllowedOrgs("not-a-repo-url", ["acme"])).toBe(false);
  expect(isPRInAllowedOrgs(undefined, ["acme"])).toBe(false);
  expect(isPRInAllowedOrgs("not-a-repo-url", [])).toBe(true);
});

test("buildScopedSearchQueries injects org qualifiers and enables all mode when scoped", () => {
  expect(
    buildScopedSearchQueries(
      {
        state: "open",
        repos: [{ name: ALL_REPOS_KEY, mode: "review-requested" }],
      },
      ["acme"]
    )
  ).toEqual(["is:pr archived:false is:open org:acme review-requested:@me"]);

  // Unscoped "all" mode is skipped
  expect(
    buildScopedSearchQueries(
      {
        state: "open",
        repos: [{ name: ALL_REPOS_KEY, mode: "all" }],
      },
      []
    )
  ).toEqual([]);

  // Org-scoped "all" mode is allowed
  expect(
    buildScopedSearchQueries(
      {
        state: "open",
        repos: [{ name: ALL_REPOS_KEY, mode: "all" }],
      },
      ["acme", "beta"]
    )
  ).toEqual(["is:pr archived:false is:open org:acme org:beta"]);
});

test("buildScopedSearchQueries filters out specific repos outside allowedOrgs", () => {
  expect(
    buildScopedSearchQueries(
      {
        state: "open",
        repos: [
          { name: "acme/web", mode: "all" },
          { name: "other/legacy", mode: "all" },
        ],
      },
      ["acme"]
    )
  ).toEqual(["is:pr archived:false is:open repo:acme/web"]);
});

test("buildScopedRepoSearchQuery scopes repo search to allowed orgs", () => {
  expect(buildScopedRepoSearchQuery("pulldash", [])).toBe("pulldash");
  expect(buildScopedRepoSearchQuery("acme/pulldash", [])).toBe(
    "org:acme pulldash"
  );
  expect(buildScopedRepoSearchQuery("pulldash", ["acme"])).toBe(
    "org:acme pulldash"
  );
  expect(buildScopedRepoSearchQuery("other/pulldash", ["acme"])).toBe(
    "org:acme pulldash"
  );
  expect(buildScopedRepoSearchQuery("beta/pulldash", ["acme", "beta"])).toBe(
    "org:beta pulldash"
  );
});

test("resolveServerScope fails closed except when the endpoint is absent", () => {
  expect(resolveServerScope(200, { allowedOrgs: ["acme"] })).toEqual({
    status: "ready",
    allowedOrgs: ["acme"],
  });
  // Any invalid entry is an error, never filtered away (which could leave
  // none and read as unscoped).
  for (const bad of [[""], [3], ["acme", "bad/org"]]) {
    expect(resolveServerScope(200, { allowedOrgs: bad }).status).toBe("error");
  }
  expect(resolveServerScope(200, { allowedOrgs: [] })).toEqual({
    status: "ready",
    allowedOrgs: [],
  });
  expect(resolveServerScope(404, null)).toEqual({
    status: "ready",
    allowedOrgs: [],
  });
  // A static host's SPA fallback (Pulldash's own index.html) means no endpoint.
  const appPage =
    '<!doctype html><head><meta name="application-name" content="pulldash" /></head>';
  expect(
    resolveServerScope(200, null, { redirected: false, html: appPage })
  ).toEqual({ status: "ready", allowedOrgs: [] });
  // An auth proxy's login page, or any redirect, fails closed.
  expect(
    resolveServerScope(200, null, {
      redirected: false,
      html: "<html><title>Sign in</title></html>",
    }).status
  ).toBe("error");
  expect(
    resolveServerScope(200, null, { redirected: true, html: appPage }).status
  ).toBe("error");
  expect(resolveServerScope(null, null).status).toBe("error");
  expect(resolveServerScope(503, null).status).toBe("error");
  expect(resolveServerScope(200, null).status).toBe("error");
  expect(resolveServerScope(200, { allowedOrgs: "acme" }).status).toBe("error");
});

test("saved filters outside the allowed orgs drop out of scope and build no queries", () => {
  const repos = [
    { name: "old-org/app", mode: "review-requested" as const },
    { name: "other/lib", mode: "authored" as const },
  ];
  expect(filtersInScope(repos, ["acme"])).toEqual([]);
  expect(buildScopedSearchQueries({ repos, state: "open" }, ["acme"])).toEqual(
    []
  );
  // "All Repos" and allowed owners stay in scope; unscoped keeps everything.
  const mixed = [...repos, { name: ALL_REPOS_KEY, mode: "all" as const }];
  expect(filtersInScope(mixed, ["acme"]).map((r) => r.name)).toEqual([
    ALL_REPOS_KEY,
  ]);
  expect(filtersInScope(repos, [])).toEqual(repos);
});

test("showPRListSkeleton stops once a fetch finishes, even with no queries or results", () => {
  const base = {
    loading: false,
    scopeReady: true,
    queryCount: 0,
    lastFetchedAt: 1,
    error: null,
  };
  // Every saved filter out of scope: no queries, fetch done → empty state.
  expect(showPRListSkeleton(base)).toBe(false);
  // Queries with an empty result → empty state, not a skeleton.
  expect(showPRListSkeleton({ ...base, queryCount: 2 })).toBe(false);
  // Before the first fetch, while loading, or before the scope is known.
  expect(
    showPRListSkeleton({ ...base, queryCount: 2, lastFetchedAt: null })
  ).toBe(true);
  expect(showPRListSkeleton({ ...base, loading: true })).toBe(true);
  expect(showPRListSkeleton({ ...base, scopeReady: false })).toBe(true);
});
