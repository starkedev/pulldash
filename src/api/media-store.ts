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
// other PR manifest.

import { createHash, randomBytes } from "crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "fs/promises";
import { join, resolve, sep } from "path";
import { isOrgSlug } from "./allowed-orgs";
import {
  formatMediaRef,
  getMediaContentType,
  isMediaId,
  isRepoName,
  MEDIA_CONTENT_TYPES,
  parsePrNumber,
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
  readonly status: 400 | 413 | 415;

  constructor(status: 400 | 413 | 415, message: string) {
    super(message);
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

  private async ensureDirs(): Promise<void> {
    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.prsDir, { recursive: true });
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

  private async readManifestFile(
    filePath: string
  ): Promise<PrMediaManifest | null> {
    try {
      const raw = await readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PrMediaManifest>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.owner !== "string" ||
        typeof parsed.repo !== "string" ||
        typeof parsed.pr !== "number" ||
        typeof parsed.updatedAt !== "number" ||
        !Array.isArray(parsed.items)
      ) {
        return null;
      }
      return {
        owner: parsed.owner,
        repo: parsed.repo,
        pr: parsed.pr,
        updatedAt: parsed.updatedAt,
        items: parsed.items.filter(isMediaId),
      };
    } catch (err) {
      if (isEnoent(err)) return null;
      return null;
    }
  }

  private async collectReferencedIds(): Promise<Set<string>> {
    const referenced = new Set<string>();
    let entries: string[];
    try {
      entries = await readdir(this.prsDir);
    } catch (err) {
      if (isEnoent(err)) return referenced;
      throw err;
    }

    for (const name of entries) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const manifestPath = assertPathWithin(
        this.prsDir,
        join(this.prsDir, name)
      );
      const manifest = await this.readManifestFile(manifestPath);
      if (!manifest) continue;
      for (const id of manifest.items) {
        referenced.add(id);
      }
    }

    return referenced;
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

      const targetBlobPath = this.blobPath(id);
      let blobExists = false;
      try {
        await stat(targetBlobPath);
        blobExists = true;
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }

      if (!blobExists) {
        await this.writeAtomic(targetBlobPath, bytes);
      }

      const manifestPath = this.prManifestPath(owner, repo, pr);
      const existing = await this.readManifestFile(manifestPath);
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

      await this.sweepExpiredUnlocked(this.now());
    });

    return {
      id,
      ref: formatMediaRef(id),
      url: `/api/media/${id}`,
      contentType: sniffed.contentType,
      bytes: bytes.byteLength,
      repo: `${owner}/${repo}`,
      pr,
    };
  }

  /**
   * Look up a stored media blob by validated ID.
   */
  async readBlob(id: string): Promise<BlobHandle | null> {
    if (!isMediaId(id)) return null;
    const contentType = getMediaContentType(id);
    if (!contentType) return null;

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
   * referenced by any remaining PR manifest.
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

      try {
        await unlink(manifestPath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
        return { removedManifest: false, deletedBlobs: [] };
      }

      const stillReferenced = await this.collectReferencedIds();
      const deletedBlobs: string[] = [];

      for (const id of manifest.items) {
        if (!isMediaId(id) || stillReferenced.has(id)) continue;
        const target = this.blobPath(id);
        try {
          await unlink(target);
          deletedBlobs.push(id);
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
      }

      return { removedManifest: true, deletedBlobs };
    });
  }

  /**
   * Remove PR manifests older than ttlMs and unlink any unreferenced blobs.
   */
  async sweepExpired(
    nowMs?: number
  ): Promise<{ deletedManifests: number; deletedBlobs: string[] }> {
    return this.withLock(() => this.sweepExpiredUnlocked(nowMs ?? this.now()));
  }

  private async sweepExpiredUnlocked(
    nowMs: number
  ): Promise<{ deletedManifests: number; deletedBlobs: string[] }> {
    let manifestFiles: string[];
    try {
      manifestFiles = await readdir(this.prsDir);
    } catch (err) {
      if (isEnoent(err)) return { deletedManifests: 0, deletedBlobs: [] };
      throw err;
    }

    const cutoff = nowMs - this.config.ttlMs;
    const expiredCandidateIds = new Set<string>();
    const survivingReferenced = new Set<string>();
    let deletedManifests = 0;

    for (const name of manifestFiles) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const manifestPath = assertPathWithin(
        this.prsDir,
        join(this.prsDir, name)
      );
      const manifest = await this.readManifestFile(manifestPath);
      if (!manifest) continue;

      if (manifest.updatedAt < cutoff) {
        try {
          await unlink(manifestPath);
          deletedManifests++;
          for (const id of manifest.items) {
            expiredCandidateIds.add(id);
          }
        } catch (err) {
          if (!isEnoent(err)) throw err;
        }
      } else {
        for (const id of manifest.items) {
          survivingReferenced.add(id);
        }
      }
    }

    if (expiredCandidateIds.size === 0) {
      return { deletedManifests, deletedBlobs: [] };
    }

    const deletedBlobs: string[] = [];
    for (const id of expiredCandidateIds) {
      if (!isMediaId(id) || survivingReferenced.has(id)) continue;
      const target = this.blobPath(id);
      try {
        await unlink(target);
        deletedBlobs.push(id);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    }

    return { deletedManifests, deletedBlobs };
  }
}
