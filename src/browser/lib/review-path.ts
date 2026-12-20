export const SHORT_REVIEW_ROUTE = "/:repo/:number";
export const FULL_REVIEW_ROUTE = "/:owner/:repo/pull/:number";

export function reviewOwner(
  { owner, repo, number }: { owner?: string; repo?: string; number?: string },
  defaultOwner?: string
) {
  if (owner) return owner;
  if (
    !repo ||
    !/^[\w.-]+$/.test(repo) ||
    !number ||
    !/^[1-9]\d*$/.test(number) ||
    !Number.isSafeInteger(Number(number))
  )
    return undefined;
  return defaultOwner;
}

export function reviewPath(
  owner: string,
  repo: string,
  number: number,
  defaultOwner?: string
) {
  return owner.toLowerCase() === defaultOwner?.toLowerCase()
    ? `/${repo}/${number}`
    : `/${owner}/${repo}/pull/${number}`;
}
