import { test, expect, afterEach } from "bun:test";
import { createHmac } from "crypto";
import { mkdtemp, rm, stat, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createApi } from "./api";
import {
  isMediaId,
  parsePrNumber,
  parseRepoSlug,
  PULLDASH_CLEANUP_ACTION,
  PULLDASH_CLEANUP_HEADER,
} from "./media-id";
import {
  MediaStore,
  parseMediaConfig,
  sniffMediaBytes,
  type MediaConfig,
} from "./media-store";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pulldash-media-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

// Minimal valid magic-byte payloads for each allowed media format
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const SAMPLE_PNG_B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0e,
]);
const SAMPLE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SAMPLE_GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const SAMPLE_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x20,
]);
const SAMPLE_MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00,
  0x00, 0x02, 0x00,
]);
const SAMPLE_WEBM = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
]);

function signWebhook(body: string, secret: string): string {
  const sig = createHmac("sha256", secret).update(body, "utf-8").digest("hex");
  return `sha256=${sig}`;
}

function makeConfig(
  dir: string,
  overrides?: Partial<MediaConfig>
): MediaConfig {
  return {
    dir,
    token: "test-upload-token",
    maxBytes: 1024 * 1024,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    ...overrides,
  };
}

// ============================================================================
// Pure Validation & Config Parsing
// ============================================================================

test("media-id helpers validate strict content-addressed IDs, repo slugs, and PR numbers", () => {
  const hash = "a".repeat(64);
  expect(isMediaId(`${hash}.png`)).toBe(true);
  expect(isMediaId(`${hash}.webm`)).toBe(true);
  expect(isMediaId(`${hash}.svg`)).toBe(false);
  expect(isMediaId(`${hash}.html`)).toBe(false);
  expect(isMediaId(`../${hash}.png`)).toBe(false);
  expect(isMediaId(`${"A".repeat(64)}.png`)).toBe(false);

  expect(parseRepoSlug("acme/app-web")).toEqual({
    owner: "acme",
    repo: "app-web",
  });
  expect(parseRepoSlug("acme/..")).toBeNull();
  expect(parseRepoSlug("acme/a/b")).toBeNull();
  expect(parseRepoSlug("-bad/app")).toBeNull();

  expect(parsePrNumber("42")).toBe(42);
  expect(parsePrNumber(42)).toBe(42);
  expect(parsePrNumber("0")).toBeNull();
  expect(parsePrNumber("042")).toBeNull();
  expect(parsePrNumber("-5")).toBeNull();
  expect(parsePrNumber("12.3")).toBeNull();
});

test("parseMediaConfig disables media when unset and fails closed when token is missing", () => {
  expect(parseMediaConfig({})).toBeNull();
  expect(parseMediaConfig({ PULLDASH_MEDIA_DIR: "   " })).toBeNull();

  expect(() => parseMediaConfig({ PULLDASH_MEDIA_DIR: "/tmp/media" })).toThrow(
    /PULLDASH_MEDIA_TOKEN is required/
  );

  expect(() =>
    parseMediaConfig({
      PULLDASH_MEDIA_DIR: "/tmp/media",
      PULLDASH_MEDIA_TOKEN: "secret",
      PULLDASH_MEDIA_MAX_BYTES: "0",
    })
  ).toThrow(/PULLDASH_MEDIA_MAX_BYTES/);

  expect(() =>
    parseMediaConfig({
      PULLDASH_MEDIA_DIR: "/tmp/media",
      PULLDASH_MEDIA_TOKEN: "secret",
      PULLDASH_MEDIA_TTL_DAYS: "-1",
    })
  ).toThrow(/PULLDASH_MEDIA_TTL_DAYS/);

  const parsed = parseMediaConfig({
    PULLDASH_MEDIA_DIR: "/tmp/media",
    PULLDASH_MEDIA_TOKEN: "secret",
    PULLDASH_MEDIA_MAX_BYTES: "2048",
    PULLDASH_MEDIA_TTL_DAYS: "7",
    PULLDASH_WEBHOOK_SECRET: "hook-secret",
  });
  expect(parsed).toEqual({
    dir: "/tmp/media",
    token: "secret",
    maxBytes: 2048,
    ttlMs: 7 * 24 * 60 * 60 * 1000,
    webhookSecret: "hook-secret",
  });
});

test("sniffMediaBytes accepts only allowed image/video magic bytes and rejects SVG/HTML/JS", () => {
  expect(sniffMediaBytes(SAMPLE_PNG)).toEqual({
    ext: "png",
    contentType: "image/png",
  });
  expect(sniffMediaBytes(SAMPLE_JPEG)).toEqual({
    ext: "jpg",
    contentType: "image/jpeg",
  });
  expect(sniffMediaBytes(SAMPLE_GIF)).toEqual({
    ext: "gif",
    contentType: "image/gif",
  });
  expect(sniffMediaBytes(SAMPLE_WEBP)).toEqual({
    ext: "webp",
    contentType: "image/webp",
  });
  expect(sniffMediaBytes(SAMPLE_MP4)).toEqual({
    ext: "mp4",
    contentType: "video/mp4",
  });
  expect(sniffMediaBytes(SAMPLE_WEBM)).toEqual({
    ext: "webm",
    contentType: "video/webm",
  });

  const enc = new TextEncoder();
  expect(sniffMediaBytes(enc.encode("<svg onload=alert(1)></svg>"))).toBeNull();
  expect(
    sniffMediaBytes(enc.encode("<!doctype html><script>x</script>"))
  ).toBeNull();
  expect(sniffMediaBytes(enc.encode("console.log('hi')"))).toBeNull();
  // EBML without webm DocType (e.g. arbitrary matroska) is rejected
  expect(
    sniffMediaBytes(
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x6d, 0x6b, 0x76])
    )
  ).toBeNull();
  // Unknown ISO BMFF brand is rejected
  expect(
    sniffMediaBytes(
      new Uint8Array([
        0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x65, 0x76, 0x69, 0x6c,
      ])
    )
  ).toBeNull();
});

// ============================================================================
// HTTP Routes: Upload, Serving, Range, Auth, Org Scoping
// ============================================================================

test("unconfigured media store reports mediaEnabled: false and does not mount /api/media", async () => {
  const app = createApi({ allowedOrgs: [], mediaConfig: null });

  const cfgRes = await app.request("/api/config");
  expect(cfgRes.status).toBe(200);
  expect(await cfgRes.json()).toEqual({ allowedOrgs: [], mediaEnabled: false });

  const uploadRes = await app.request("/api/media", { method: "POST" });
  expect(uploadRes.status).toBe(404);
});

test("POST /api/media enforces bearer auth, allowedOrgs, maxBytes, and magic bytes", async () => {
  const dir = await makeTempDir();
  const app = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir, { maxBytes: 32 }),
  });

  const cfgRes = await app.request("/api/config");
  expect(await cfgRes.json()).toEqual({
    allowedOrgs: ["acme"],
    mediaEnabled: true,
  });

  // Missing auth -> 401
  expect(
    (
      await app.request("/api/media?repo=acme/app&pr=1", {
        method: "POST",
        body: SAMPLE_PNG,
      })
    ).status
  ).toBe(401);

  // Wrong token -> 401
  expect(
    (
      await app.request("/api/media?repo=acme/app&pr=1", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
        body: SAMPLE_PNG,
      })
    ).status
  ).toBe(401);

  // Disallowed org -> 403
  expect(
    (
      await app.request("/api/media?repo=other/app&pr=1", {
        method: "POST",
        headers: { Authorization: "Bearer test-upload-token" },
        body: SAMPLE_PNG,
      })
    ).status
  ).toBe(403);

  // SVG masquerading as image/png -> 415
  expect(
    (
      await app.request("/api/media?repo=acme/app&pr=1", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-upload-token",
          "Content-Type": "image/png",
        },
        body: "<svg onload=alert(1)></svg>",
      })
    ).status
  ).toBe(415);

  // Oversized payload -> 413
  const oversized = new Uint8Array(64);
  oversized.set(SAMPLE_PNG, 0);
  expect(
    (
      await app.request("/api/media?repo=acme/app&pr=1", {
        method: "POST",
        headers: { Authorization: "Bearer test-upload-token" },
        body: oversized,
      })
    ).status
  ).toBe(413);

  // Valid multipart upload -> 201
  const form = new FormData();
  form.set("repo", "ACME/app");
  form.set("pr", "7");
  form.set("file", new File([SAMPLE_PNG], "shot.png", { type: "image/png" }));

  const okRes = await app.request("/api/media", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: form,
  });
  expect(okRes.status).toBe(201);
  const body = (await okRes.json()) as {
    id: string;
    ref: string;
    url: string;
    contentType: string;
    bytes: number;
    repo: string;
    pr: number;
  };
  expect(isMediaId(body.id)).toBe(true);
  expect(body.ref).toBe(`pulldash-media://${body.id}`);
  expect(body.url).toBe(`/api/media/${body.id}`);
  expect(body.contentType).toBe("image/png");
  expect(body.bytes).toBe(SAMPLE_PNG.byteLength);
  expect(body.repo).toBe("ACME/app");
  expect(body.pr).toBe(7);
});

test("GET /api/media/:id serves with security headers, Range support, and rejects bad IDs", async () => {
  const dir = await makeTempDir();
  const app = createApi({ allowedOrgs: [], mediaConfig: makeConfig(dir) });

  const uploadRes = await app.request("/api/media?repo=acme/app&pr=12", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: SAMPLE_MP4,
  });
  expect(uploadRes.status).toBe(201);
  const { id } = (await uploadRes.json()) as { id: string };

  // Full fetch
  const getRes = await app.request(`/api/media/${id}`);
  expect(getRes.status).toBe(200);
  expect(getRes.headers.get("content-type")).toBe("video/mp4");
  expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(getRes.headers.get("content-disposition")).toBe("inline");
  expect(getRes.headers.get("cache-control")).toBe(
    "private, max-age=31536000, immutable"
  );
  expect(getRes.headers.get("accept-ranges")).toBe("bytes");
  expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(SAMPLE_MP4);

  // Byte range fetch (used by browser <video> scrubbing)
  const rangeRes = await app.request(`/api/media/${id}`, {
    headers: { Range: "bytes=4-7" },
  });
  expect(rangeRes.status).toBe(206);
  expect(rangeRes.headers.get("content-range")).toBe(
    `bytes 4-7/${SAMPLE_MP4.byteLength}`
  );
  expect(new TextDecoder().decode(await rangeRes.arrayBuffer())).toBe("ftyp");

  // Unsatisfiable range -> 416
  const badRange = await app.request(`/api/media/${id}`, {
    headers: { Range: "bytes=999-1000" },
  });
  expect(badRange.status).toBe(416);

  // Traversal / invalid extension -> 400
  expect((await app.request("/api/media/..%2Fsecret.png")).status).toBe(400);
  expect((await app.request(`/api/media/${"a".repeat(64)}.svg`)).status).toBe(
    400
  );

  // Missing valid ID -> 404
  expect((await app.request(`/api/media/${"b".repeat(64)}.png`)).status).toBe(
    404
  );
});

// ============================================================================
// Reference-Counted PR Merge Cleanup & Canary Safety
// ============================================================================

test("DELETE /api/media/pr/:owner/:repo/:number removes exclusive blobs, keeps shared blobs, and spares unrelated files", async () => {
  const dir = await makeTempDir();
  const app = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir),
  });

  // Upload shared PNG to PR #1 and PR #2, plus exclusive PNG_B to PR #1
  const up1Shared = await app.request("/api/media?repo=acme/app&pr=1", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: SAMPLE_PNG,
  });
  const up1Exclusive = await app.request("/api/media?repo=acme/app&pr=1", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: SAMPLE_PNG_B,
  });
  const up2Shared = await app.request("/api/media?repo=acme/app&pr=2", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: SAMPLE_PNG,
  });

  const sharedId = ((await up1Shared.json()) as { id: string }).id;
  const exclusiveId = ((await up1Exclusive.json()) as { id: string }).id;
  expect(((await up2Shared.json()) as { id: string }).id).toBe(sharedId);

  // Place canary files that must never be touched by cleanup
  const rootCanary = join(dir, "canary-root.txt");
  const blobCanary = join(dir, "blobs", "canary.txt");
  await writeFile(rootCanary, "keep-me");
  await writeFile(blobCanary, "keep-me-too");

  // Unauthenticated DELETE -> 401
  expect(
    (await app.request("/api/media/pr/acme/app/1", { method: "DELETE" })).status
  ).toBe(401);

  // Cross-site DELETE with spoofed header -> 401
  expect(
    (
      await app.request("/api/media/pr/acme/app/1", {
        method: "DELETE",
        headers: {
          [PULLDASH_CLEANUP_HEADER]: PULLDASH_CLEANUP_ACTION,
          "Sec-Fetch-Site": "cross-site",
        },
      })
    ).status
  ).toBe(401);

  // Mismatched Origin -> 401
  expect(
    (
      await app.request("http://localhost:3002/api/media/pr/acme/app/1", {
        method: "DELETE",
        headers: {
          [PULLDASH_CLEANUP_HEADER]: PULLDASH_CLEANUP_ACTION,
          Origin: "https://evil.example",
        },
      })
    ).status
  ).toBe(401);

  // Same-origin browser cleanup for PR #1 succeeds
  const del1 = await app.request(
    "http://localhost:3002/api/media/pr/acme/app/1",
    {
      method: "DELETE",
      headers: {
        [PULLDASH_CLEANUP_HEADER]: PULLDASH_CLEANUP_ACTION,
        Origin: "http://localhost:3002",
        "Sec-Fetch-Site": "same-origin",
      },
    }
  );
  expect(del1.status).toBe(200);
  expect(await del1.json()).toEqual({
    ok: true,
    removedManifest: true,
    deletedBlobs: [exclusiveId],
  });

  // Exclusive blob is gone; shared blob is still served for PR #2
  expect((await app.request(`/api/media/${exclusiveId}`)).status).toBe(404);
  expect((await app.request(`/api/media/${sharedId}`)).status).toBe(200);

  // Cleaning up PR #2 with bearer token now deletes the formerly shared blob
  const del2 = await app.request("/api/media/pr/acme/app/2", {
    method: "DELETE",
    headers: { Authorization: "Bearer test-upload-token" },
  });
  expect(del2.status).toBe(200);
  expect(await del2.json()).toEqual({
    ok: true,
    removedManifest: true,
    deletedBlobs: [sharedId],
  });
  expect((await app.request(`/api/media/${sharedId}`)).status).toBe(404);

  // Canary files untouched
  expect((await stat(rootCanary)).isFile()).toBe(true);
  expect((await stat(blobCanary)).isFile()).toBe(true);
});

// ============================================================================
// GitHub Webhook Cleanup
// ============================================================================

test("POST /api/media/webhook verifies HMAC-SHA256 and cleans up only merged PRs", async () => {
  const dir = await makeTempDir();
  const secret = "webhook-test-secret";

  // Without webhookSecret configured -> 404
  const noHookApp = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir),
  });
  expect(
    (await noHookApp.request("/api/media/webhook", { method: "POST" })).status
  ).toBe(404);

  const app = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir, { webhookSecret: secret }),
  });

  const up = await app.request("/api/media?repo=acme/app&pr=99", {
    method: "POST",
    headers: { Authorization: "Bearer test-upload-token" },
    body: SAMPLE_WEBP,
  });
  const { id } = (await up.json()) as { id: string };

  const mergedPayload = JSON.stringify({
    action: "closed",
    pull_request: { number: 99, merged: true },
    repository: { name: "app", owner: { login: "acme" } },
  });

  // Bad signature -> 401
  expect(
    (
      await app.request("/api/media/webhook", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-Hub-Signature-256": "sha256=" + "0".repeat(64),
        },
        body: mergedPayload,
      })
    ).status
  ).toBe(401);

  // Closed without merge -> no cleanup
  const unmergedPayload = JSON.stringify({
    action: "closed",
    pull_request: { number: 99, merged: false },
    repository: { name: "app", owner: { login: "acme" } },
  });
  const unmergedRes = await app.request("/api/media/webhook", {
    method: "POST",
    headers: {
      "X-GitHub-Event": "pull_request",
      "X-Hub-Signature-256": signWebhook(unmergedPayload, secret),
    },
    body: unmergedPayload,
  });
  expect(unmergedRes.status).toBe(200);
  expect(await unmergedRes.json()).toEqual({ ok: true, cleaned: false });
  expect((await app.request(`/api/media/${id}`)).status).toBe(200);

  // Disallowed org -> 403
  const otherOrgPayload = JSON.stringify({
    action: "closed",
    pull_request: { number: 99, merged: true },
    repository: { name: "app", owner: { login: "other-org" } },
  });
  expect(
    (
      await app.request("/api/media/webhook", {
        method: "POST",
        headers: {
          "X-GitHub-Event": "pull_request",
          "X-Hub-Signature-256": signWebhook(otherOrgPayload, secret),
        },
        body: otherOrgPayload,
      })
    ).status
  ).toBe(403);

  // Valid signed merged webhook -> deletes PR media
  const mergedRes = await app.request("/api/media/webhook", {
    method: "POST",
    headers: {
      "X-GitHub-Event": "pull_request",
      "X-Hub-Signature-256": signWebhook(mergedPayload, secret),
    },
    body: mergedPayload,
  });
  expect(mergedRes.status).toBe(200);
  expect(await mergedRes.json()).toEqual({
    ok: true,
    cleaned: true,
    removedManifest: true,
    deletedBlobs: [id],
  });
  expect((await app.request(`/api/media/${id}`)).status).toBe(404);
});

// ============================================================================
// Deterministic TTL Expiry Sweep (Injected Clock, No Real Timers)
// ============================================================================

test("MediaStore sweeps expired PR manifests and unreferenced blobs using injected clock", async () => {
  const dir = await makeTempDir();
  let currentTime = 1_700_000_000_000;
  const ttlMs = 7 * 24 * 60 * 60 * 1000;

  const store = new MediaStore(makeConfig(dir, { ttlMs }), {
    now: () => currentTime,
  });

  const oldMedia = await store.store({
    owner: "acme",
    repo: "app",
    pr: 10,
    bytes: SAMPLE_PNG,
  });
  const sharedMedia = await store.store({
    owner: "acme",
    repo: "app",
    pr: 10,
    bytes: SAMPLE_JPEG,
  });

  // Advance 5 days (within TTL): PR #11 references sharedMedia and freshMedia
  currentTime += 5 * 24 * 60 * 60 * 1000;
  await store.store({
    owner: "acme",
    repo: "app",
    pr: 11,
    bytes: SAMPLE_JPEG,
  });
  const freshMedia = await store.store({
    owner: "acme",
    repo: "app",
    pr: 11,
    bytes: SAMPLE_WEBM,
  });

  // Advance another 3 days (total 8 days since PR #10 -> PR #10 expired, PR #11 still fresh)
  currentTime += 3 * 24 * 60 * 60 * 1000;
  const sweep = await store.sweepExpired();

  expect(sweep).toEqual({
    deletedManifests: 1,
    deletedBlobs: [oldMedia.id],
  });
  expect(await store.readBlob(oldMedia.id)).toBeNull();
  expect(await store.readBlob(sharedMedia.id)).not.toBeNull();
  expect(await store.readBlob(freshMedia.id)).not.toBeNull();
});
