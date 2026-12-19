import { expect, test } from "bun:test";
import { addRepoFilter, ALL_REPOS_KEY, DEFAULT_CONFIG } from "./filter-config";

test("default config and newly added repo filters show authored PRs", () => {
  expect(DEFAULT_CONFIG.repos).toEqual([
    { name: ALL_REPOS_KEY, mode: "authored" },
  ]);

  const added = addRepoFilter(DEFAULT_CONFIG, "starkedev/stayble");
  expect(added.repos.at(-1)).toEqual({
    name: "starkedev/stayble",
    mode: "authored",
  });
  expect(addRepoFilter(added, "starkedev/stayble")).toBe(added);
});
