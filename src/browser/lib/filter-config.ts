// PR list filter configuration: types and defaults shared by the home page.

export type FilterMode =
  | "review-requested"
  | "reviewed"
  | "authored"
  | "authored-by"
  | "involves"
  | "all";

// Special constant for "All Repos" global filter
export const ALL_REPOS_KEY = "__all_repos__";

// Repository with its filter mode
export interface RepoFilter {
  name: string;
  mode: FilterMode;
  authoredBy?: string; // Username for "authored-by" filter mode
  enabled?: boolean; // Whether the filter is active (defaults to true)
}

// Filter configuration stored in localStorage
export interface FilterConfig {
  repos: RepoFilter[];
  state: "open" | "closed" | "all";
}

// Mode a filter starts with: the user's own PRs
export const DEFAULT_FILTER_MODE: FilterMode = "authored";

export const DEFAULT_CONFIG: FilterConfig = {
  // Default to showing the user's own PRs across all repos
  repos: [{ name: ALL_REPOS_KEY, mode: DEFAULT_FILTER_MODE }],
  state: "open",
};

// Add a repo filter in the default mode; a repo already present is left as is.
export function addRepoFilter(
  config: FilterConfig,
  fullName: string
): FilterConfig {
  if (config.repos.some((r) => r.name === fullName)) return config;
  return {
    ...config,
    repos: [...config.repos, { name: fullName, mode: DEFAULT_FILTER_MODE }],
  };
}
