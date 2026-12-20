// ============================================================================
// Client-Side Trigger for Cleaning Up Self-Hosted PR Media on Merge
// ============================================================================

import { isOrgSlug } from "../../api/allowed-orgs";
import {
  isRepoName,
  parsePrNumber,
  PULLDASH_CLEANUP_ACTION,
  PULLDASH_CLEANUP_HEADER,
} from "../../api/media-id";
import { extractMediaRefs } from "./html-preview";

export interface MergeablePrLike {
  merged?: boolean | null;
  merged_at?: string | null;
  body?: string | null;
}

/**
 * Whether viewing this PR should trigger an opportunistic media cleanup call:
 * only when the server has media storage enabled, the PR is already merged,
 * and the PR description references at least one `pulldash-media://` asset.
 */
export function shouldTriggerMergedCleanup(
  pr: MergeablePrLike,
  mediaEnabled: boolean
): boolean {
  if (!mediaEnabled) return false;
  if (!pr.merged && !pr.merged_at) return false;
  return extractMediaRefs(pr.body ?? "").length > 0;
}

/**
 * Ask the self-hosted Pulldash server to delete media exclusively referenced
 * by a PR. Best-effort and never throws so merge / navigation are never blocked.
 */
export async function requestPrMediaCleanup(
  owner: string,
  repo: string,
  prNumber: number,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (
    !isOrgSlug(owner) ||
    !isRepoName(repo) ||
    parsePrNumber(prNumber) === null
  ) {
    return false;
  }

  try {
    const res = await fetchImpl(
      `/api/media/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${prNumber}`,
      {
        method: "DELETE",
        headers: {
          [PULLDASH_CLEANUP_HEADER]: PULLDASH_CLEANUP_ACTION,
        },
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Deduplicate opportunistic cleanup calls per PR within a browser session.
 */
export function createPrCleanupTracker() {
  const triggered = new Set<string>();
  return {
    claim(owner: string, repo: string, prNumber: number): boolean {
      const key = `${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
      if (triggered.has(key)) return false;
      triggered.add(key);
      return true;
    },
  };
}

export const mergedPrCleanupTracker = createPrCleanupTracker();
