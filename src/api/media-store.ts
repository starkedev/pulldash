// ============================================================================
// Self-Hosted PR Media Store (Filesystem-backed, Content-Addressed)
// ============================================================================
// Stores screenshots and videos for PR HTML previews on local disk under
// PULLDASH_MEDIA_DIR:
//   blobs/<sha256>.<ext>             content-addressed media blobs
//   prs/<owner>_<repo>_<pr>.json     per-PR manifest of referenced blob IDs
//
// Deletion is reference-counted across PR manifests: cleaning up a merged PR
// removes its manifest and unlinks only blobs no longer referenced by any
// other PR manifest. If any manifest can't be read, nothing is deleted.

import { createHash, randomBytes } from "crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  utimes,
  writeFile,
} from "fs/promises";
import { basename, join, resolve, sep } from "path";
import { isOrgSlug } from "./allowed-orgs";
import {
  formatMediaRef,
  getMediaContentType,
  isMediaId,
  isRepoName,
  MEDIA_CONTENT_TYPES,
  parsePrNumber,
  prMediaPath,
  type MediaExt,
} from "./media-id";

export const DEFAULT_MEDIA_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB
export const DEFAULT_MEDIA_TTL_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface MediaConfig {
  dir: string;
  token: string;
  maxBytes: number;
  ttlMs: number;
  webhookSecret?: string;
}

export interface StoredMedia {
  id: string;
  ref: string;
  url: string;
  contentType: string;
  bytes: number;
  repo: string;
  pr: number;
}

export interface BlobHandle {
  id: string;
  filePath: string;
  size: number;
  contentType: string;
}

export interface PrMediaManifest {
  owner: string;
  repo: string;
  pr: number;
  updatedAt: number;
  items: string[];
}

export class MediaError extends Error {
  readonly status: 400 | 413 | 415 | 500;

  constructor(
    status: 400 | 413 | 415 | 500,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "MediaError";
    this.status = status;
  }
}

/**
 * Parse media store configuration from environment variables.
 * Unset/blank PULLDASH_MEDIA_DIR disables the media store (`null`).
 * Setting PULLDASH_MEDIA_DIR without PULLDASH_MEDIA_TOKEN throws so a
 * deployment never starts with unauthenticated uploads.
 */
export function parseMediaConfig(
  env: Record<string, string | undefined>
): MediaConfig | null {
  const rawDir = env.PULLDASH_MEDIA_DIR?.trim();
  if (!rawDir) return null;

  const token = env.PULLDASH_MEDIA_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "PULLDASH_MEDIA_TOKEN is required when PULLDASH_MEDIA_DIR is set"
    );
  }

  let maxBytes = DEFAULT_MEDIA_MAX_BYTES;
  const rawMaxBytes = env.PULLDASH_MEDIA_MAX_BYTES?.trim();
  if (rawMaxBytes) {
    if (!/^[1-9]\d*$/.test(rawMaxBytes)) {
      throw new Error(
        `PULLDASH_MEDIA_MAX_BYTES must be a positive integer, got ${JSON.stringify(rawMaxBytes)}`
      );
    }
    maxBytes = Number(rawMaxBytes);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(
        `PULLDASH_MEDIA_MAX_BYTES is out of range: ${JSON.stringify(rawMaxBytes)}`
      );
    }
  }

  let ttlDays = DEFAULT_MEDIA_TTL_DAYS;
  const rawTtlDays = env.PULLDASH_MEDIA_TTL_DAYS?.trim();
  if (rawTtlDays) {
    if (!/^[1-9]\d*$/.test(rawTtlDays)) {
      throw new Error(
        `PULLDASH_MEDIA_TTL_DAYS must be a positive integer, got ${JSON.stringify(rawTtlDays)}`
      );
    }
    ttlDays = Number(rawTtlDays);
    if (!Number.isSafeInteger(ttlDays) || ttlDays <= 0) {
      throw new Error(
        `PULLDASH_MEDIA_TTL_DAYS is out of range: ${JSON.stringify(rawTtlDays)}`
      );
    }
  }

  const webhookSecret = env.PULLDASH_WEBHOOK_SECRET?.trim() || undefined;

  return {
    dir: resolve(rawDir),
    token,
    maxBytes,
    ttlMs: ttlDays * MS_PER_DAY,
    webhookSecret,
  };
}

// ============================================================================
// Magic-Byte Sniffing (Never trust client Content-Type or filename)
// ============================================================================

const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "hvc1",
  "hev1",
  "M4V ",
  "M4VH",
  "M4VP",
  "qt  ",
  "MSNV",
  "dash",
  "mp71",
]);

function matchesBytes(
  bytes: Uint8Array,
  offset: number,
  sig: number[]
): boolean {
  if (bytes.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[offset + i] !== sig[i]) return false;
  }
  return true;
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return "";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[start + i]);
  }
  return out;
}

/**
 * Inspect leading magic bytes and return the canonical extension + MIME type.
 * Explicitly rejects SVG, HTML, JS, XML, and arbitrary binary payloads.
 */
export function sniffMediaBytes(
  bytes: Uint8Array
): { ext: MediaExt; contentType: string } | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    matchesBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return { ext: "png", contentType: MEDIA_CONTENT_TYPES.png };
  }

  // JPEG: FF D8 FF
  if (matchesBytes(bytes, 0, [0xff, 0xd8, 0xff])) {
    return { ext: "jpg", contentType: MEDIA_CONTENT_TYPES.jpg };
  }

  // GIF: GIF87a or GIF89a
  if (bytes.length >= 6) {
    const header = readAscii(bytes, 0, 6);
    if (header === "GIF87a" || header === "GIF89a") {
      return { ext: "gif", contentType: MEDIA_CONTENT_TYPES.gif };
    }
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 4) === "WEBP"
  ) {
    return { ext: "webp", contentType: MEDIA_CONTENT_TYPES.webp };
  }

  // WebM: EBML header (1A 45 DF A3) with DocType "webm" in the opening header
  if (matchesBytes(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    const headerScanLen = Math.min(bytes.length, 64);
    const headerText = readAscii(bytes, 4, headerScanLen - 4);
    if (headerText.includes("webm")) {
      return { ext: "webm", contentType: MEDIA_CONTENT_TYPES.webm };
    }
  }

  // MP4 / ISO BMFF: [size:4]["ftyp"][major_brand:4]
  if (bytes.length >= 12 && readAscii(bytes, 4, 4) === "ftyp") {
    const boxSize =
      ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    const brand = readAscii(bytes, 8, 4);
    if ((boxSize === 0 || boxSize >= 12) && MP4_BRANDS.has(brand)) {
      return { ext: "mp4", contentType: MEDIA_CONTENT_TYPES.mp4 };
    }
  }

  return null;
}

// ============================================================================
// Filesystem Media Store
// ============================================================================

function assertPathWithin(baseDir: string, candidatePath: string): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(candidatePath);
  if (!resolvedTarget.startsWith(resolvedBase + sep)) {
    throw new Error(`Path escapes managed directory: ${candidatePath}`);
  }
  return resolvedTarget;
}

function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

const TEMP_FILE_RE = /^\.tmp-\d+-[0-9a-f]{16}$/;

function referencedIds(manifests: Iterable<PrMediaManifest>): Set<string> {
  return new Set(Array.from(manifests).flatMap((m) => m.items));
}

export class MediaStore {
  readonly config: MediaConfig;
  private readonly blobsDir: string;
  private readonly prsDir: string;
  private readonly now: () => number;
  private lock: Promise<void> = Promise.resolve();

  constructor(config: MediaConfig, options?: { now?: () => number }) {
    this.config = config;
    this.blobsDir = resolve(config.dir, "blobs");
    this.prsDir = resolve(config.dir, "prs");
    this.now = options?.now ?? (() => Date.now());
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const prev = this.lock;
    this.lock = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Create the store's directories. Blobs without a prs/ directory mean every
   * PR record was lost: refuse rather than start over with an empty one, which
   * would make all of them look unreferenced to the next sweeps.
   */
  private async ensureDirs(): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true });
    try {
      await stat(this.prsDir);
    } catch (err) {
      if (!isEnoent(err)) throw err;
      if ((await readdir(this.blobsDir)).some(isMediaId)) {
        throw new MediaError(
          500,
          "The media store's prs/ directory is missing but blobs/ has media. " +
            "Restore prs/, or create it empty to let unrecorded media expire"
        );
      }
      await mkdir(this.prsDir, { recursive: true });
    }
  }

  private blobPath(id: string): string {
    if (!isMediaId(id)) {
      throw new MediaError(400, "Invalid media id");
    }
    return assertPathWithin(this.blobsDir, join(this.blobsDir, id));
  }

  private prManifestPath(owner: string, repo: string, pr: number): string {
    if (!isOrgSlug(owner) || !isRepoName(repo) || parsePrNumber(pr) === null) {
      throw new MediaError(400, "Invalid repository or PR number");
    }
    const filename = `${owner.toLowerCase()}_${repo.toLowerCase()}_${pr}.json`;
    return assertPathWithin(this.prsDir, join(this.prsDir, filename));
  }

  private async writeAtomic(
    targetPath: string,
    data: Uint8Array | string
  ): Promise<void> {
    const dir = targetPath.slice(0, targetPath.lastIndexOf(sep));
    const tmpPath = assertPathWithin(
      dir,
      // Matches TEMP_FILE_RE, so a sweep can remove it if this is interrupted
      join(dir, `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`)
    );
    try {
      await writeFile(tmpPath, data);
      await rename(tmpPath, targetPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  /**
   * Read one manifest, or null when it doesn't exist. Any other failure throws:
   * treating an unreadable or corrupt manifest as empty would let cleanup
   * delete blobs it still references.
   */
  private async readManifestFile(
    filePath: string
  ): Promise<PrMediaManifest | null> {
    let reason: unknown = "invalid contents";
    try {
      const parsed = JSON.parse(
        await readFile(filePath, "utf-8")
      ) as Partial<PrMediaManifest> | null;
      if (
        parsed &&
        typeof parsed.owner === "string" &&
        typeof parsed.repo === "string" &&
        typeof parsed.pr === "number" &&
        typeof parsed.updatedAt === "number" &&
        Array.isArray(parsed.items) &&
        parsed.items.every(isMediaId)
      ) {
        return parsed as PrMediaManifest;
      }
    } catch (err) {
      if (isEnoent(err)) return null;
      reason = err;
    }
    throw new MediaError(
      500,
      `Cannot read media manifest ${basename(filePath)}; nothing was changed`,
      { cause: reason }
    );
  }

  /** Every PR manifest by path. Throws if any of them can't be read. */
  private async readManifests(): Promise<Map<string, PrMediaManifest>> {
    const manifests = new Map<string, PrMediaManifest>();
    for (const name of await readdir(this.prsDir)) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const path = assertPathWithin(this.prsDir, join(this.prsDir, name));
      const manifest = await this.readManifestFile(path);
      if (manifest) manifests.set(path, manifest);
    }
    return manifests;
  }

  /** Unlink a file in the store. False when it was already gone. */
  private async unlinkIfPresent(path: string): Promise<boolean> {
    try {
      await unlink(path);
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  /**
   * Store a media asset for a PR, returning its content-addressed ID and ref.
   * Performs a lazy TTL sweep after persisting so expired media does not accumulate.
   */
  async store(input: {
    owner: string;
    repo: string;
    pr: number;
    bytes: Uint8Array;
  }): Promise<StoredMedia> {
    const { owner, repo, pr, bytes } = input;
    if (!isOrgSlug(owner) || !isRepoName(repo) || parsePrNumber(pr) === null) {
      throw new MediaError(400, "Invalid repository or PR number");
    }
    if (bytes.byteLength === 0) {
      throw new MediaError(400, "Empty media payload");
    }
    if (bytes.byteLength > this.config.maxBytes) {
      throw new MediaError(
        413,
        `Media payload exceeds limit of ${this.config.maxBytes} bytes`
      );
    }

    const sniffed = sniffMediaBytes(bytes);
    if (!sniffed) {
      throw new MediaError(
        415,
        "Unsupported media type (allowed: PNG, JPEG, WebP, GIF, MP4, WebM)"
      );
    }

    const hash = createHash("sha256").update(bytes).digest("hex");
    const id = `${hash}.${sniffed.ext}`;

    await this.withLock(async () => {
      await this.ensureDirs();

      const manifestPath = this.prManifestPath(owner, repo, pr);
      const existing = await this.readManifestFile(manifestPath);

      // Renew an existing blob's age, so no sweep takes it for an abandoned
      // one before the manifest below references it.
      const targetBlobPath = this.blobPath(id);
      const uploadedAt = new Date(this.now());
      try {
        await utimes(targetBlobPath, uploadedAt, uploadedAt);
      } catch (err) {
        if (!isEnoent(err)) throw err;
        await this.writeAtomic(targetBlobPath, bytes);
      }

      const items = new Set<string>(existing?.items ?? []);
      items.add(id);

      const nextManifest: PrMediaManifest = {
        owner,
        repo,
        pr,
        updatedAt: this.now(),
        items: Array.from(items),
      };
      await this.writeAtomic(
        manifestPath,
        JSON.stringify(nextManifest, null, 2)
      );

      // The media is stored: a failed sweep must not fail the upload
      try {
        await this.sweepExpiredUnlocked(this.now());
      } catch (err) {
        console.error("Media TTL sweep failed:", err);
      }
    });

    return {
      id,
      ref: formatMediaRef(id),
      url: `${prMediaPath(owner, repo, pr)}${id}`,
      contentType: sniffed.contentType,
      bytes: bytes.byteLength,
      repo: `${owner}/${repo}`,
      pr,
    };
  }

  /**
   * Look up a media blob that the given PR's record lists. Null when the
   * record, the ID or the blob isn't there; throws when the record can't be
   * read.
   */
  async readPrBlob(
    owner: string,
    repo: string,
    pr: number,
    id: string
  ): Promise<BlobHandle | null> {
    if (!prMediaPath(owner, repo, pr)) return null;
    const contentType = getMediaContentType(id);
    if (!contentType) return null;

    const manifest = await this.readManifestFile(
      this.prManifestPath(owner, repo, pr)
    );
    if (!manifest?.items.includes(id)) return null;

    const filePath = this.blobPath(id);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) return null;
      return {
        id,
        filePath,
        size: info.size,
        contentType,
      };
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  /**
   * Remove a PR's media manifest and delete any blobs that are no longer
   * referenced by any remaining PR manifest. Deletes nothing, and throws, when
   * the remaining references can't be established.
   */
  async deletePrMedia(
    owner: string,
    repo: string,
    pr: number
  ): Promise<{ removedManifest: boolean; deletedBlobs: string[] }> {
    const manifestPath = this.prManifestPath(owner, repo, pr);

    return this.withLock(async () => {
      const manifest = await this.readManifestFile(manifestPath);
      if (!manifest) {
        return { removedManifest: false, deletedBlobs: [] };
      }

      const others = await this.readManifests();
      others.delete(manifestPath);
      const stillReferenced = referencedIds(others.values());

      const removedManifest = await this.unlinkIfPresent(manifestPath);
      const deletedBlobs: string[] = [];
      for (const id of manifest.items) {
        if (stillReferenced.has(id)) continue;
        if (await this.unlinkIfPresent(this.blobPath(id))) {
          deletedBlobs.push(id);
        }
      }

      return { removedManifest, deletedBlobs };
    });
  }

  /**
   * Remove PR manifests older than ttlMs and unlink the blobs only they
   * referenced, plus what an interrupted upload or cleanup left behind: blobs
   * no manifest references and temp files, both older than ttlMs. Deletes
   * nothing, and throws, when the surviving references can't be established.
   */
  async sweepExpired(
    nowMs?: number
  ): Promise<{ deletedManifests: number; deletedBlobs: string[] }> {
    return this.withLock(() => this.sweepExpiredUnlocked(nowMs ?? this.now()));
  }

  private async sweepExpiredUnlocked(
    nowMs: number
  ): Promise<{ deletedManifests: number; deletedBlobs: string[] }> {
    const cutoff = nowMs - this.config.ttlMs;
    const surviving = await this.readManifests();
    const expired = new Map<string, PrMediaManifest>();
    for (const [path, manifest] of surviving) {
      if (manifest.updatedAt >= cutoff) continue;
      expired.set(path, manifest);
      surviving.delete(path);
    }

    const stillReferenced = referencedIds(surviving.values());
    const unreferenced = referencedIds(expired.values());
    for (const id of await this.staleFiles(this.blobsDir, isMediaId, cutoff)) {
      unreferenced.add(id);
    }

    let deletedManifests = 0;
    for (const path of expired.keys()) {
      if (await this.unlinkIfPresent(path)) deletedManifests++;
    }
    const deletedBlobs: string[] = [];
    for (const id of unreferenced) {
      if (stillReferenced.has(id)) continue;
      if (await this.unlinkIfPresent(this.blobPath(id))) deletedBlobs.push(id);
    }
    for (const dir of [this.blobsDir, this.prsDir]) {
      const isTemp = (name: string) => TEMP_FILE_RE.test(name);
      for (const name of await this.staleFiles(dir, isTemp, cutoff)) {
        await this.unlinkIfPresent(assertPathWithin(dir, join(dir, name)));
      }
    }

    return { deletedManifests, deletedBlobs };
  }

  /** Matching regular files (never symlinks) last modified before `cutoff`. */
  private async staleFiles(
    dir: string,
    matches: (name: string) => boolean,
    cutoff: number
  ): Promise<string[]> {
    const stale: string[] = [];
    for (const name of await readdir(dir)) {
      if (!matches(name)) continue;
      const info = await lstat(join(dir, name)).catch((err) => {
        if (isEnoent(err)) return null;
        throw err;
      });
      if (info?.isFile() && info.mtimeMs < cutoff) stale.push(name);
    }
    return stale;
  }
}
