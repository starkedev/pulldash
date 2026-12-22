// ============================================================================
// Shared Media Identifiers & PR Ref Validation (server + browser)
// ============================================================================
// Pure module with no Node/server imports so both src/api and src/browser
// share the exact same media ID and repo/PR validation rules.

import { isOrgSlug } from "./allowed-orgs";

export const PULLDASH_MEDIA_SCHEME = "pulldash-media://" as const;

export const MEDIA_EXTENSIONS = [
  "png",
  "jpg",
  "webp",
  "gif",
  "mp4",
  "webm",
] as const;

export type MediaExt = (typeof MEDIA_EXTENSIONS)[number];

export const MEDIA_CONTENT_TYPES: Readonly<Record<MediaExt, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  webm: "video/webm",
};

const MEDIA_ID_RE = /^[0-9a-f]{64}\.(png|jpg|webp|gif|mp4|webm)$/;
const REPO_NAME_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const MAX_PR_NUMBER = 2_147_483_647;

export function isMediaId(value: unknown): value is string {
  return typeof value === "string" && MEDIA_ID_RE.test(value);
}

export function getMediaExt(id: string): MediaExt | null {
  const match = MEDIA_ID_RE.exec(id);
  return match ? (match[1] as MediaExt) : null;
}

export function getMediaContentType(id: string): string | null {
  const ext = getMediaExt(id);
  return ext ? MEDIA_CONTENT_TYPES[ext] : null;
}

export function isVideoMediaId(id: string): boolean {
  const ext = getMediaExt(id);
  return ext === "mp4" || ext === "webm";
}

export function formatMediaRef(id: string): string {
  return `${PULLDASH_MEDIA_SCHEME}${id}`;
}

export function isRepoName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "." &&
    value !== ".." &&
    REPO_NAME_RE.test(value)
  );
}

/**
 * URL prefix a PR's media is served under; append a media ID. Null when the
 * coordinates aren't valid.
 */
export function prMediaPath(
  owner: string,
  repo: string,
  pr: number
): string | null {
  if (!isOrgSlug(owner) || !isRepoName(repo) || parsePrNumber(pr) === null) {
    return null;
  }
  return `/api/media/pr/${owner}/${repo}/${pr}/`;
}

export function parseRepoSlug(
  value: unknown
): { owner: string; repo: string } | null {
  if (typeof value !== "string") return null;
  const parts = value.trim().split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!isOrgSlug(owner) || !isRepoName(repo)) return null;
  return { owner, repo };
}

export function parsePrNumber(value: unknown): number | null {
  if (typeof value === "number") {
    if (Number.isInteger(value) && value >= 1 && value <= MAX_PR_NUMBER) {
      return value;
    }
    return null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!POSITIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PR_NUMBER) {
    return null;
  }
  return parsed;
}
