// ============================================================================
// Configurable GitHub Organization Scoping
// ============================================================================
// Allows self-hosted Pulldash instances (via PULLDASH_ORGS) to restrict
// PR search queries, repo search, and displayed PRs to specific GitHub orgs.

/**
 * Parse a comma/whitespace-separated list of org names into deduplicated,
 * trimmed org slugs (preserving original casing, deduplicating case-insensitively).
 */
export function parseAllowedOrgs(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const part of raw.split(/[,\s]+/)) {
    const cleaned = part.trim().replace(/^@/, "");
    if (!cleaned) continue;
    // Basic GitHub org/owner slug characters only
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }

  return result;
}

/**
 * Returns true if `ownerOrFullName` (either "owner" or "owner/repo") belongs
 * to `allowedOrgs` (or when `allowedOrgs` is empty, meaning unscoped).
 */
export function isRepoInAllowedOrgs(
  ownerOrFullName: string,
  allowedOrgs: string[]
): boolean {
  if (allowedOrgs.length === 0) return true;
  const owner = ownerOrFullName.split("/")[0]?.trim().toLowerCase();
  if (!owner) return false;
  return allowedOrgs.some((org) => org.toLowerCase() === owner);
}

/**
 * Return GitHub Search `org:<slug>` qualifiers for the configured orgs.
 */
export function buildOrgQualifiers(allowedOrgs: string[]): string[] {
  return allowedOrgs.map((org) => `org:${org}`);
}

/**
 * Build a GitHub repository search query scoped to `allowedOrgs` when set.
 */
export function buildScopedRepoSearchQuery(
  rawInput: string,
  allowedOrgs: string[]
): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return "";

  const slashMatch = trimmed.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (allowedOrgs.length === 0) {
    if (slashMatch) {
      const [, org, name] = slashMatch;
      return `org:${org} ${name}`;
    }
    return trimmed;
  }

  // When org-scoped, strip any non-allowed owner prefix or honor an allowed one
  if (slashMatch) {
    const [, org, name] = slashMatch;
    if (isRepoInAllowedOrgs(org, allowedOrgs)) {
      return `org:${org} ${name}`;
    }
    return `${buildOrgQualifiers(allowedOrgs).join(" ")} ${name}`;
  }

  return `${buildOrgQualifiers(allowedOrgs).join(" ")} ${trimmed}`;
}

export interface ScopedRepoFilter {
  name: string;
  mode:
    | "review-requested"
    | "reviewed"
    | "authored"
    | "authored-by"
    | "involves"
    | "all";
  authoredBy?: string;
  enabled?: boolean;
}

export interface ScopedFilterConfig {
  repos: ScopedRepoFilter[];
  state: "open" | "closed" | "all";
}

export const ALL_REPOS_KEY = "__all_repos__";

/**
 * The saved repo filters that apply under `allowedOrgs`: "All Repos" always
 * does, a specific repo only when its owner is allowed. Filters saved before
 * scoping was configured can all fall outside it.
 */
export function filtersInScope<T extends { name: string }>(
  repos: T[],
  allowedOrgs: string[]
): T[] {
  return repos.filter(
    (r) => r.name === ALL_REPOS_KEY || isRepoInAllowedOrgs(r.name, allowedOrgs)
  );
}

function getModeFilter(
  mode: ScopedRepoFilter["mode"],
  authoredBy?: string
): string {
  switch (mode) {
    case "review-requested":
      return "review-requested:@me";
    case "reviewed":
      return "reviewed-by:@me";
    case "authored":
      return "author:@me";
    case "authored-by":
      return authoredBy ? `author:${authoredBy}` : "";
    case "involves":
      return "involves:@me";
    default:
      return "";
  }
}

/**
 * Build GitHub Search queries from filter config, applying `allowedOrgs`
 * scoping when configured. When org-scoped, "All Repos" also supports `all`
 * mode (every PR in the scoped org(s)).
 */
export function buildScopedSearchQueries(
  config: ScopedFilterConfig,
  allowedOrgs: string[] = []
): string[] {
  const enabledRepos = config.repos.filter((r) => r.enabled !== false);
  if (enabledRepos.length === 0) return [];

  const stateFilter =
    config.state === "open"
      ? "is:open"
      : config.state === "closed"
        ? "is:closed"
        : "";

  const orgQualifiers = buildOrgQualifiers(allowedOrgs);
  const queries: string[] = [];

  const allReposFilters = enabledRepos.filter((r) => r.name === ALL_REPOS_KEY);
  const specificRepos = filtersInScope(enabledRepos, allowedOrgs).filter(
    (r) => r.name !== ALL_REPOS_KEY
  );

  for (const filter of allReposFilters) {
    // Skip unscoped "all" mode across all of GitHub; allow it when org-scoped
    if (filter.mode === "all" && orgQualifiers.length === 0) continue;
    if (filter.mode === "authored-by" && !filter.authoredBy) continue;

    const parts = ["is:pr", "archived:false"];
    if (stateFilter) parts.push(stateFilter);
    parts.push(...orgQualifiers);
    const modeFilter = getModeFilter(filter.mode, filter.authoredBy);
    if (modeFilter) parts.push(modeFilter);
    queries.push(parts.join(" "));
  }

  if (specificRepos.length > 0) {
    const byModeKey = new Map<
      string,
      { mode: ScopedRepoFilter["mode"]; authoredBy?: string; repos: string[] }
    >();
    for (const repo of specificRepos) {
      const key =
        repo.mode === "authored-by"
          ? `${repo.mode}:${repo.authoredBy || ""}`
          : repo.mode;
      const existing = byModeKey.get(key);
      if (existing) {
        existing.repos.push(repo.name);
      } else {
        byModeKey.set(key, {
          mode: repo.mode,
          authoredBy: repo.authoredBy,
          repos: [repo.name],
        });
      }
    }

    for (const [, { mode, authoredBy, repos }] of byModeKey) {
      if (mode === "authored-by" && !authoredBy) continue;

      const parts = ["is:pr", "archived:false"];
      if (stateFilter) parts.push(stateFilter);
      parts.push(...repos.map((r) => `repo:${r}`));
      const modeFilter = getModeFilter(mode, authoredBy);
      if (modeFilter) parts.push(modeFilter);
      queries.push(parts.join(" "));
    }
  }

  return queries;
}

/**
 * Org scope as reported by the self-hosted server's `GET /api/config`.
 * `error` must block PR/repo searches: failing open would show PRs from
 * orgs a scoped deployment is meant to hide.
 */
export type ServerScope =
  | { status: "loading" }
  | { status: "ready"; allowedOrgs: string[] }
  | { status: "error"; message: string };

/** Marker in Pulldash's own index.html (`<meta name="application-name" content="pulldash">`). */
const APP_PAGE_MARKER =
  /<meta\s+name=["']application-name["']\s+content=["']pulldash["']/i;

/**
 * A non-JSON `/api/config` response: whether fetch followed a redirect, and
 * the page's HTML.
 */
export interface NonJsonResponse {
  redirected: boolean;
  html: string;
}

/**
 * Resolve `/api/config`'s response into a scope. `httpStatus` is null when
 * the request itself failed. Only a host without the endpoint means unscoped:
 * a 404, or a static host answering with Pulldash's own index.html (its SPA
 * fallback), unredirected. Any other page — an auth proxy's login page, say —
 * and any other failure or malformed JSON body is an error, so scoping fails
 * closed.
 */
export function resolveServerScope(
  httpStatus: number | null,
  body: unknown,
  nonJson?: NonJsonResponse
): ServerScope {
  if (httpStatus === 404) return { status: "ready", allowedOrgs: [] };
  if (nonJson && httpStatus !== null && httpStatus >= 200 && httpStatus < 300) {
    return !nonJson.redirected && APP_PAGE_MARKER.test(nonJson.html)
      ? { status: "ready", allowedOrgs: [] }
      : {
          status: "error",
          message:
            "/api/config returned a page that isn't Pulldash (signed out of an auth proxy?)",
        };
  }
  if (httpStatus === null) {
    return { status: "error", message: "Could not reach /api/config" };
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    return {
      status: "error",
      message: `/api/config returned HTTP ${httpStatus}`,
    };
  }
  const orgs =
    body && typeof body === "object"
      ? (body as { allowedOrgs?: unknown }).allowedOrgs
      : undefined;
  if (!Array.isArray(orgs)) {
    return { status: "error", message: "/api/config returned invalid data" };
  }
  return {
    status: "ready",
    allowedOrgs: orgs.filter(
      (o): o is string => typeof o === "string" && o.length > 0
    ),
  };
}

/**
 * Whether the PR list shows its loading skeleton: while loading or waiting on
 * the org scope, or before the first fetch for the current queries has
 * finished. Never once a fetch has finished: an empty result (or no queries,
 * when every saved filter is out of scope) shows the empty state instead.
 */
export function showPRListSkeleton(o: {
  loading: boolean;
  scopeReady: boolean;
  queryCount: number;
  lastFetchedAt: number | null;
  error: string | null;
}): boolean {
  if (o.loading || !o.scopeReady) return true;
  return o.queryCount > 0 && !o.lastFetchedAt && !o.error;
}
