// ============================================================================
// HTTP Routes for Self-Hosted PR Media (/api/media/*)
// ============================================================================

import { createHash, createHmac, timingSafeEqual } from "crypto";
import { open, readFile } from "fs/promises";
import { Hono } from "hono";
import { isOrgSlug } from "./allowed-orgs";
import { isRepoName, parsePrNumber, parseRepoSlug } from "./media-id";
import { MediaError, type BlobHandle, type MediaStore } from "./media-store";

const MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_WEBHOOK_BYTES = 2 * 1024 * 1024;

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf-8").digest();
}

export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string
): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  return timingSafeEqual(sha256Digest(provided), sha256Digest(expectedToken));
}

export function verifyWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader) return false;
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signatureHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function isOwnerAllowed(owner: string, allowedOrgs: string[]): boolean {
  if (allowedOrgs.length === 0) return true;
  const lower = owner.toLowerCase();
  return allowedOrgs.some((org) => org.toLowerCase() === lower);
}

async function readBodyCapped(
  request: Request,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    if (Number(contentLength.trim()) > maxBytes) {
      throw new MediaError(413, `Payload exceeds limit of ${maxBytes} bytes`);
    }
  }

  const stream = request.body;
  if (!stream) return new Uint8Array(0);

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MediaError(413, `Payload exceeds limit of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function parseSingleByteRange(
  header: string,
  size: number
): { start: number; end: number } | "invalid" {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";
  if (size === 0) return "invalid";

  if (!rawStart && rawEnd) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return "invalid";
    }
    const start = Math.max(0, size - suffixLength);
    return { start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return "invalid";
  }

  if (!rawEnd) {
    return { start, end: size - 1 };
  }

  const end = Math.min(Number(rawEnd), size - 1);
  if (!Number.isSafeInteger(end) || end < start) {
    return "invalid";
  }

  return { start, end };
}

/** `If-None-Match` comparison: a list, `*`, and proxy-weakened tags all match. */
function matchesEtag(header: string | undefined, etag: string): boolean {
  return (header ?? "")
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === etag || tag === "*");
}

async function readFileRange(
  filePath: string,
  start: number,
  end: number
): Promise<Buffer> {
  const length = end - start + 1;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        length - offset,
        start + offset
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

export function createMediaRoutes(
  store: MediaStore,
  allowedOrgs: string[]
): Hono {
  const routes = new Hono();

  // Log server-side failures; a MediaError says what to repair
  routes.onError((err, c) => {
    console.error("Media request failed:", err);
    if (err instanceof MediaError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: "Media request failed" }, 500);
  });

  // Upload media asset for a PR (bearer token required)
  routes.post("/", async (c) => {
    if (!verifyBearerToken(c.req.header("authorization"), store.config.token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    try {
      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      let rawRepo: unknown;
      let rawPr: unknown;
      let bytes: Uint8Array;

      if (contentType.includes("multipart/form-data")) {
        // Cap the raw body before parsing: any field can be oversized, not
        // only the file, and Content-Length may be absent.
        const body = await readBodyCapped(
          c.req.raw,
          store.config.maxBytes + MULTIPART_OVERHEAD_BYTES
        );
        const form = await new Response(body, {
          headers: { "Content-Type": c.req.header("content-type")! },
        }).formData();
        rawRepo = form.get("repo");
        rawPr = form.get("pr");
        const file = form.get("file");
        if (!(file instanceof Blob)) {
          return c.json({ error: "Missing multipart field 'file'" }, 400);
        }
        if (file.size > store.config.maxBytes) {
          throw new MediaError(
            413,
            `Media payload exceeds limit of ${store.config.maxBytes} bytes`
          );
        }
        bytes = new Uint8Array(await file.arrayBuffer());
      } else {
        rawRepo = c.req.query("repo");
        rawPr = c.req.query("pr");
        bytes = await readBodyCapped(c.req.raw, store.config.maxBytes);
      }

      const parsedRepo = parseRepoSlug(rawRepo);
      if (!parsedRepo) {
        return c.json({ error: "Invalid 'repo' (expected owner/repo)" }, 400);
      }

      const prNumber = parsePrNumber(rawPr);
      if (prNumber === null) {
        return c.json(
          { error: "Invalid 'pr' (expected positive integer)" },
          400
        );
      }

      if (!isOwnerAllowed(parsedRepo.owner, allowedOrgs)) {
        return c.json(
          {
            error: `Repository owner '${parsedRepo.owner}' is outside allowed orgs`,
          },
          403
        );
      }

      const stored = await store.store({
        owner: parsedRepo.owner,
        repo: parsedRepo.repo,
        pr: prNumber,
        bytes,
      });

      return c.json(stored, 201);
    } catch (err) {
      if (err instanceof MediaError && err.status !== 500) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  // Optional GitHub webhook for automatic cleanup on PR merge
  routes.post("/webhook", async (c) => {
    const secret = store.config.webhookSecret;
    if (!secret) {
      return c.json({ error: "Webhook not configured" }, 404);
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readBodyCapped(c.req.raw, MAX_WEBHOOK_BYTES);
    } catch (err) {
      if (err instanceof MediaError) {
        return c.json({ error: err.message }, err.status);
      }
      return c.json({ error: "Invalid webhook body" }, 400);
    }

    if (
      !verifyWebhookSignature(
        rawBody,
        c.req.header("x-hub-signature-256"),
        secret
      )
    ) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    const event = c.req.header("x-github-event");
    if (event !== "pull_request") {
      return c.json({ ok: true, cleaned: false });
    }

    let payload: {
      action?: unknown;
      pull_request?: { merged?: unknown; number?: unknown };
      repository?: { owner?: { login?: unknown }; name?: unknown };
    };
    try {
      payload = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      return c.json({ error: "Invalid JSON payload" }, 400);
    }

    if (payload.action !== "closed" || payload.pull_request?.merged !== true) {
      return c.json({ ok: true, cleaned: false });
    }

    const owner = payload.repository?.owner?.login;
    const repo = payload.repository?.name;
    const prNumber = parsePrNumber(payload.pull_request?.number);

    if (!isOrgSlug(owner) || !isRepoName(repo) || prNumber === null) {
      return c.json({ error: "Invalid pull_request metadata in webhook" }, 400);
    }

    if (!isOwnerAllowed(owner, allowedOrgs)) {
      return c.json(
        { error: `Repository owner '${owner}' is outside allowed orgs` },
        403
      );
    }

    const result = await store.deletePrMedia(owner, repo, prNumber);
    return c.json({ ok: true, cleaned: true, ...result });
  });

  // Delete all media referenced exclusively by a PR (bearer token required)
  routes.delete("/pr/:owner/:repo/:number", async (c) => {
    if (!verifyBearerToken(c.req.header("authorization"), store.config.token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const owner = c.req.param("owner");
    const repo = c.req.param("repo");
    const prNumber = parsePrNumber(c.req.param("number"));

    if (!isOrgSlug(owner) || !isRepoName(repo) || prNumber === null) {
      return c.json({ error: "Invalid owner, repo, or PR number" }, 400);
    }

    if (!isOwnerAllowed(owner, allowedOrgs)) {
      return c.json(
        { error: `Repository owner '${owner}' is outside allowed orgs` },
        403
      );
    }

    const result = await store.deletePrMedia(owner, repo, prNumber);
    return c.json({ ok: true, ...result });
  });

  // Serve a PR's media. IDs are visible in PR bodies, so knowing one is not
  // enough: that PR's own record must list it. Every refusal is the same 404,
  // decided before any range or cache header is looked at.
  routes.get("/pr/:owner/:repo/:number/:id", async (c) => {
    const { owner, repo, number, id } = c.req.param();
    const pr = parsePrNumber(number);
    let handle: BlobHandle | null = null;
    if (pr !== null && isOwnerAllowed(owner, allowedOrgs)) {
      try {
        handle = await store.readPrBlob(owner, repo, pr, id);
      } catch (err) {
        console.error("Cannot serve PR media:", err);
      }
    }
    if (!handle) {
      return c.json({ error: "Media not found" }, 404);
    }

    // Media is deleted when its PR merges, so browsers must check back before
    // reusing a cached copy. The ID is a content hash: a match costs no body.
    const cacheHeaders = {
      "Cache-Control": "private, no-cache",
      ETag: `"${id}"`,
    };
    if (matchesEtag(c.req.header("if-none-match"), cacheHeaders.ETag)) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }

    const baseHeaders: Record<string, string> = {
      ...cacheHeaders,
      "Content-Type": handle.contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
      "Accept-Ranges": "bytes",
    };

    const rangeHeader = c.req.header("range");
    if (rangeHeader) {
      const parsedRange = parseSingleByteRange(rangeHeader, handle.size);
      if (parsedRange === "invalid") {
        return new Response(null, {
          status: 416,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes */${handle.size}`,
          },
        });
      }

      const slice = await readFileRange(
        handle.filePath,
        parsedRange.start,
        parsedRange.end
      );
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          ...baseHeaders,
          "Content-Range": `bytes ${parsedRange.start}-${parsedRange.end}/${handle.size}`,
          "Content-Length": String(slice.byteLength),
        },
      });
    }

    const body = await readFile(handle.filePath);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Length": String(body.byteLength),
      },
    });
  });

  return routes;
}
