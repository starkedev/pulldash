import { expect, test } from "bun:test";
import { matchPath } from "react-router-dom";
import {
  SHORT_REVIEW_ROUTE,
  FULL_REVIEW_ROUTE,
  reviewOwner,
  reviewPath,
} from "./review-path";

test("short and legacy review links resolve to the same scoped PR", () => {
  for (const repo of ["relay", ".loom", "stayble"]) {
    const path = reviewPath("StarkeDev", repo, 2, "starkedev");
    expect(path).toBe(`/${repo}/2`);
    const short = matchPath(SHORT_REVIEW_ROUTE, path)!.params;
    const legacy = matchPath(
      FULL_REVIEW_ROUTE,
      `/starkedev/${repo}/pull/2`
    )!.params;
    expect({ ...short, owner: reviewOwner(short, "starkedev") }).toEqual(
      legacy
    );
    expect(reviewOwner(short)).toBeUndefined();
    expect(reviewOwner(legacy)).toBe("starkedev");
  }
});

test("ambiguous or different owners keep full links and malformed shortcuts stay closed", () => {
  for (const scope of [undefined, "other"]) {
    expect(reviewPath("org", "repo", 1, scope)).toBe("/org/repo/pull/1");
  }
  for (const number of ["0", "-1", "2abc", "9007199254740992"]) {
    expect(reviewOwner({ repo: "relay", number }, "org")).toBeUndefined();
  }
  expect(reviewOwner({ repo: "a/b", number: "1" }, "org")).toBeUndefined();
});
