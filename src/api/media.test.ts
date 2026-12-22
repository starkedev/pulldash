import { test, expect, afterEach, spyOn } from "bun:test";
import { createHmac } from "crypto";
import {
  lutimes,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createApi } from "./api";
import { isMediaId, parsePrNumber, parseRepoSlug } from "./media-id";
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

test("without a media store, everything under /api/media is a 404", async () => {
  const app = createApi({ allowedOrgs: [], mediaConfig: null });

  // Answered here, so the server doesn't fall back to its app page (200, HTML)
  const mediaRes = await app.request(
    `/api/media/pr/acme/app/1/${"a".repeat(64)}.png`
  );
  expect(mediaRes.status).toBe(404);
  expect(mediaRes.headers.get("content-type")).toContain("application/json");

  const uploadRes = await app.request("/api/media", { method: "POST" });
  expect(uploadRes.status).toBe(404);
});

test("POST /api/media enforces bearer auth, allowedOrgs, maxBytes, and magic bytes", async () => {
  const dir = await makeTempDir();
  const app = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir, { maxBytes: 32 }),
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
  expect(body.url).toBe(`/api/media/pr/ACME/app/7/${body.id}`);
  expect((await app.request(body.url)).status).toBe(200);
  expect(body.contentType).toBe("image/png");
  expect(body.bytes).toBe(SAMPLE_PNG.byteLength);
  expect(body.repo).toBe("ACME/app");
  expect(body.pr).toBe(7);
});

test("POST /api/media stops reading a multipart body without Content-Length once it passes the limit", async () => {
  const dir = await makeTempDir();
  const app = createApi({
    allowedOrgs: [],
    mediaConfig: makeConfig(dir, { maxBytes: 32 }),
  });

  // A small valid file behind a 4 MiB junk field, sent in 64 KiB chunks
  const enc = new TextEncoder();
  const field = (name: string) =>
    `--b\r\nContent-Disposition: form-data; name="${name}"`;
  const chunks: Uint8Array[] = [
    enc.encode(
      `${field("repo")}\r\n\r\nacme/app\r\n${field("pr")}\r\n\r\n1\r\n` +
        `${field("file")}; filename="a.png"\r\n\r\n`
    ),
    SAMPLE_PNG,
    enc.encode(`\r\n${field("junk")}\r\n\r\n`),
    ...Array.from({ length: 64 }, () => new Uint8Array(64 * 1024).fill(97)),
    enc.encode("\r\n--b--\r\n"),
  ];
  let sent = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent < chunks.length) controller.enqueue(chunks[sent++]);
        else controller.close();
      },
    },
    { highWaterMark: 0 }
  );

  const res = await app.request("/api/media", {
    method: "POST",
    headers: {
      Authorization: "Bearer test-upload-token",
      "Content-Type": "multipart/form-data; boundary=b",
    },
    body,
  });
  expect(res.status).toBe(413);
  expect(sent).toBeLessThan(10);
});

test("GET media must be revalidated, so deleted media stops being served", async () => {
  const dir = await makeTempDir();
  const app = createApi({ allowedOrgs: [], mediaConfig: makeConfig(dir) });
  const auth = { Authorization: "Bearer test-upload-token" };

  const up = await app.request("/api/media?repo=acme/app&pr=1", {
    method: "POST",
    headers: auth,
    body: SAMPLE_PNG,
  });
  const { id } = (await up.json()) as { id: string };

  const first = await app.request(`/api/media/pr/acme/app/1/${id}`);
  expect(first.headers.get("cache-control")).toBe("private, no-cache");
  const etag = first.headers.get("etag")!;
  expect(etag).toBe(`"${id}"`);

  // A proxy may weaken the ETag; a different one gets the full body
  for (const [ifNoneMatch, status] of [
    [etag, 304],
    [`"other", W/${etag}`, 304],
    ['"other"', 200],
  ] as const) {
    const res = await app.request(`/api/media/pr/acme/app/1/${id}`, {
      headers: { "If-None-Match": ifNoneMatch },
    });
    expect(res.status).toBe(status);
    expect(res.headers.get("etag")).toBe(etag);
    expect((await res.arrayBuffer()).byteLength).toBe(
      status === 304 ? 0 : SAMPLE_PNG.byteLength
    );
  }

  await app.request("/api/media/pr/acme/app/1", {
    method: "DELETE",
    headers: auth,
  });
  const gone = await app.request(`/api/media/pr/acme/app/1/${id}`, {
    headers: { "If-None-Match": etag },
  });
  expect(gone.status).toBe(404);
});

test("GET media serves with security headers, Range support, and rejects bad IDs", async () => {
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
  const getRes = await app.request(`/api/media/pr/acme/app/12/${id}`);
  expect(getRes.status).toBe(200);
  expect(getRes.headers.get("content-type")).toBe("video/mp4");
  expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(getRes.headers.get("content-disposition")).toBe("inline");
  expect(getRes.headers.get("accept-ranges")).toBe("bytes");
  expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(SAMPLE_MP4);

  // Byte range fetch (used by browser <video> scrubbing)
  const rangeRes = await app.request(`/api/media/pr/acme/app/12/${id}`, {
    headers: { Range: "bytes=4-7" },
  });
  expect(rangeRes.status).toBe(206);
  expect(rangeRes.headers.get("content-range")).toBe(
    `bytes 4-7/${SAMPLE_MP4.byteLength}`
  );
  expect(new TextDecoder().decode(await rangeRes.arrayBuffer())).toBe("ftyp");

  // Unsatisfiable range -> 416
  const badRange = await app.request(`/api/media/pr/acme/app/12/${id}`, {
    headers: { Range: "bytes=999-1000" },
  });
  expect(badRange.status).toBe(416);

  // Only the store answers here, never the app page
  expect((await app.request(`/api/media/${id}`)).status).toBe(404);
});

test("media is served only through a PR whose own record lists it, and every refusal looks the same", async () => {
  const dir = await makeTempDir();
  const unscoped = createApi({ allowedOrgs: [], mediaConfig: makeConfig(dir) });
  const app = createApi({
    allowedOrgs: ["acme"],
    mediaConfig: makeConfig(dir),
  });
  const upload = async (repo: string, pr: number, body: typeof SAMPLE_PNG) => {
    const res = await unscoped.request(`/api/media?repo=${repo}&pr=${pr}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-upload-token" },
      body,
    });
    return ((await res.json()) as { id: string }).id;
  };
  const id = await upload("acme/app", 1, SAMPLE_PNG);
  await upload("acme/app", 2, SAMPLE_PNG_B);
  await upload("other/app", 1, SAMPLE_PNG);
  await upload("acme/app", 3, SAMPLE_PNG);
  const record = join(dir, "prs", "acme_app_3.json");
  await writeFile(record, (await Bun.file(record).text()).slice(0, -2));

  const answer = async (path: string, init: RequestInit) => {
    const res = await app.request(`/api/media/pr/${path}`, init);
    return [res.status, Object.fromEntries(res.headers), await res.text()];
  };
  const requests: RequestInit[] = [
    {},
    { method: "HEAD" },
    { headers: { Range: "bytes=0-3" } },
    { headers: { Range: "bytes=999-" } },
    { headers: { "If-None-Match": `"${id}"` } },
    { headers: { "If-None-Match": "*" } },
  ];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  for (const [index, init] of requests.entries()) {
    const own = await answer(`acme/app/1/${id}`, init);
    expect(own[0]).toBe([200, 200, 206, 416, 304, 304][index]);
    expect((await answer(`ACME/App/1/${id}`, init))[0]).toBe(own[0]);

    const missing = await answer(`acme/app/1/${"b".repeat(64)}.png`, init);
    expect(missing[0]).toBe(404);
    for (const path of [
      `acme/app/2/${id}`, // The PR has media, but not this
      `acme/app/9/${id}`, // The PR has no record
      `other/app/1/${id}`, // Listed there, but outside the allowed orgs
      `acme/app/3/${id}`, // Listed there, but the record is corrupt
      `acme/app/01/${id}`,
      `acme/..%2Fapp/1/${id}`,
      `acme/app/1/..%2F${id}`,
      `acme/app/1/${"a".repeat(64)}.svg`,
    ]) {
      expect(await answer(path, init)).toEqual(missing);
    }
  }
  expect(logged).toHaveBeenCalledTimes(requests.length);
  logged.mockRestore();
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

  // Without the media token, no header a client can send allows a delete
  for (const headers of [
    {},
    { Authorization: "Bearer wrong-token" },
    {
      "X-Pulldash-Action": "cleanup-pr-media",
      Origin: "http://localhost:3002",
      "Sec-Fetch-Site": "same-origin",
    },
  ] as Record<string, string>[]) {
    const res = await app.request(
      "http://localhost:3002/api/media/pr/acme/app/1",
      { method: "DELETE", headers }
    );
    expect(res.status).toBe(401);
  }
  expect(
    (await app.request(`/api/media/pr/acme/app/1/${exclusiveId}`)).status
  ).toBe(200);
  expect(
    (await app.request(`/api/media/pr/acme/app/1/${sharedId}`)).status
  ).toBe(200);

  const del1 = await app.request("/api/media/pr/acme/app/1", {
    method: "DELETE",
    headers: { Authorization: "Bearer test-upload-token" },
  });
  expect(del1.status).toBe(200);
  expect(await del1.json()).toEqual({
    ok: true,
    removedManifest: true,
    deletedBlobs: [exclusiveId],
  });

  // Exclusive blob is gone; shared blob is still served for PR #2
  expect(
    (await app.request(`/api/media/pr/acme/app/1/${exclusiveId}`)).status
  ).toBe(404);
  expect(
    (await app.request(`/api/media/pr/acme/app/2/${sharedId}`)).status
  ).toBe(200);

  // Cleaning up PR #2 now deletes the formerly shared blob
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
  expect(
    (await app.request(`/api/media/pr/acme/app/2/${sharedId}`)).status
  ).toBe(404);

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
  expect((await app.request(`/api/media/pr/acme/app/99/${id}`)).status).toBe(
    200
  );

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
  expect((await app.request(`/api/media/pr/acme/app/99/${id}`)).status).toBe(
    404
  );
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
  expect((await readdir(join(dir, "blobs"))).sort()).toEqual(
    [sharedMedia.id, freshMedia.id].sort()
  );
});

test("cleanup deletes nothing while any PR manifest is unreadable or corrupt", async () => {
  const dir = await makeTempDir();
  const ttlMs = 7 * 24 * 60 * 60 * 1000;
  const start = Date.now();
  let currentTime = start;
  const app = createApi({
    allowedOrgs: [],
    mediaConfig: makeConfig(dir, { ttlMs }),
    now: () => currentTime,
  });
  const auth = { Authorization: "Bearer test-upload-token" };
  const upload = async (pr: number, body: Uint8Array<ArrayBuffer>) => {
    const res = await app.request(`/api/media?repo=acme/app&pr=${pr}`, {
      method: "POST",
      headers: auth,
      body,
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const deletePr1 = () =>
    app.request("/api/media/pr/acme/app/1", {
      method: "DELETE",
      headers: auth,
    });

  const shared = await upload(1, SAMPLE_PNG);
  await upload(2, SAMPLE_PNG);
  const manifest2 = join(dir, "prs", "acme_app_2.json");
  const valid = await Bun.file(manifest2).text();
  const logged = spyOn(console, "error").mockImplementation(() => {});

  const breakages: Array<() => Promise<unknown>> = [
    // Not a readable file (stands in for any I/O or permission error)
    () => mkdir(manifest2),
    // Truncated JSON, wrong shape, and an item that isn't a media ID
    () => writeFile(manifest2, valid.slice(0, 40)),
    () => writeFile(manifest2, "null"),
    () => writeFile(manifest2, valid.replace(shared, shared.slice(1))),
  ];
  for (const breakManifest of breakages) {
    await rm(manifest2, { recursive: true });
    await breakManifest();

    currentTime = start;
    const res = await deletePr1();
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain(
      "acme_app_2.json"
    );

    // PR #1 is now expired: the upload succeeds, its TTL sweep deletes nothing
    currentTime = start + 2 * ttlMs;
    logged.mockClear();
    await upload(3, SAMPLE_JPEG);
    expect(logged).toHaveBeenCalledTimes(1);
    expect((await readdir(join(dir, "prs"))).sort()).toEqual([
      "acme_app_1.json",
      "acme_app_2.json",
      "acme_app_3.json",
    ]);
    expect(
      (await app.request(`/api/media/pr/acme/app/1/${shared}`)).status
    ).toBe(200);
  }
  logged.mockRestore();

  // A manifest that is simply gone references nothing, so cleanup proceeds
  await rm(manifest2, { recursive: true });
  const res = await deletePr1();
  expect(await res.json()).toEqual({
    ok: true,
    removedManifest: true,
    deletedBlobs: [shared],
  });
});

test("the TTL sweep removes old unreferenced blobs and nothing else", async () => {
  const dir = await makeTempDir();
  const ttlMs = 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const old = new Date(now - 2 * ttlMs);
  const store = new MediaStore(makeConfig(dir, { ttlMs }), { now: () => now });
  const upload = (pr: number, bytes: Uint8Array) =>
    store.store({ owner: "acme", repo: "app", pr, bytes });

  const referenced = await upload(1, SAMPLE_PNG);
  const blobs = join(dir, "blobs");
  await utimes(join(blobs, referenced.id), old, old);

  // What an upload interrupted between its blob and its manifest leaves behind
  const orphan = await upload(2, SAMPLE_JPEG);
  const reused = await upload(2, SAMPLE_WEBP);
  await unlink(join(dir, "prs", "acme_app_2.json"));

  const hex = (c: string) => c.repeat(64);
  const outside = join(dir, "outside.png");
  const oldCanaries = [
    outside,
    join(dir, `${hex("a")}.png`),
    join(dir, "prs", `${hex("a")}.png`),
    join(blobs, "canary.txt"),
    join(blobs, `${hex("a")}.svg`),
    join(blobs, `${hex("a")}.png.bak`),
    join(blobs, `${hex("A")}.png`),
  ];
  for (const path of oldCanaries) await writeFile(path, "keep");
  const youngOrphan = join(blobs, `${hex("b")}.png`);
  await writeFile(youngOrphan, "keep");
  await mkdir(join(blobs, `${hex("c")}.png`));
  await symlink(outside, join(blobs, `${hex("d")}.png`));
  await lutimes(join(blobs, `${hex("d")}.png`), old, old);
  for (const path of [
    ...oldCanaries,
    join(blobs, `${hex("c")}.png`),
    join(blobs, orphan.id),
    join(blobs, reused.id),
  ]) {
    await utimes(path, old, old);
  }

  // Uploading the same bytes again claims the old blob and renews its age, so
  // it stays safe even before its manifest is written.
  await store.store({
    owner: "acme",
    repo: "app",
    pr: 3,
    bytes: SAMPLE_WEBP,
  });
  expect((await stat(join(blobs, reused.id))).mtimeMs).toBeGreaterThan(
    now - ttlMs
  );

  // That upload's sweep removed only the orphan
  expect((await readdir(blobs)).sort()).toEqual(
    [
      referenced.id,
      reused.id,
      "canary.txt",
      `${hex("a")}.svg`,
      `${hex("a")}.png.bak`,
      `${hex("A")}.png`,
      `${hex("b")}.png`,
      `${hex("c")}.png`,
      `${hex("d")}.png`,
    ].sort()
  );
  for (const path of oldCanaries) {
    expect(await Bun.file(path).text()).toBe("keep");
  }
});

test("the TTL sweep removes temp files left by killed writes, by exact name only", async () => {
  const dir = await makeTempDir();
  const ttlMs = 7 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  const old = new Date(now - 2 * ttlMs);
  const store = new MediaStore(makeConfig(dir, { ttlMs }), { now: () => now });
  const upload = () =>
    store.store({ owner: "acme", repo: "app", pr: 1, bytes: SAMPLE_PNG });
  await upload();

  const hex = "0123456789abcdef";
  const temp = `.tmp-123-${hex}`;
  const outside = join(dir, temp);
  await writeFile(outside, "keep");
  await utimes(outside, old, old);
  const kept = [
    `.tmp-123-${hex}0`,
    `.tmp-123-${hex.slice(1)}`,
    `.tmp-123-${hex.toUpperCase()}`,
    `.tmp-x-${hex}`,
    `x.tmp-123-${hex}`,
    `.tmp-123-${hex}.png`,
  ];
  const link = `.tmp-4-${hex}`;
  const folder = `.tmp-5-${hex}`;
  const young = `.tmp-6-${hex}`;
  for (const sub of ["blobs", "prs"].map((name) => join(dir, name))) {
    for (const name of [temp, ...kept, young]) {
      await writeFile(join(sub, name), "partial");
    }
    await symlink(outside, join(sub, link));
    await lutimes(join(sub, link), old, old);
    await mkdir(join(sub, folder));
    for (const name of [temp, ...kept, folder]) {
      await utimes(join(sub, name), old, old);
    }
  }

  const { id } = await upload();
  const survivors = [...kept, link, folder, young];
  expect((await readdir(join(dir, "blobs"))).sort()).toEqual(
    [id, ...survivors].sort()
  );
  expect((await readdir(join(dir, "prs"))).sort()).toEqual(
    ["acme_app_1.json", ...survivors].sort()
  );
  expect(await Bun.file(outside).text()).toBe("keep");
});

test("losing the PR records stops uploads with a reason instead of letting media expire", async () => {
  const dir = await makeTempDir();
  const ttlMs = 7 * 24 * 60 * 60 * 1000;
  let now = Date.now();
  const app = createApi({
    allowedOrgs: [],
    mediaConfig: makeConfig(dir, { ttlMs }),
    now: () => now,
  });
  const upload = (body: Uint8Array<ArrayBuffer>) =>
    app.request("/api/media?repo=acme/app&pr=1", {
      method: "POST",
      headers: { Authorization: "Bearer test-upload-token" },
      body,
    });
  await upload(SAMPLE_PNG);
  const blobs = await readdir(join(dir, "blobs"));
  await rm(join(dir, "prs"), { recursive: true });
  now += 2 * ttlMs;

  // The state persists: every later upload says so, and nothing is deleted
  const logged = spyOn(console, "error").mockImplementation(() => {});
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await upload(SAMPLE_JPEG);
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain(
      "prs/ directory is missing"
    );
    expect(logged).toHaveBeenCalledTimes(attempt);
    expect(await readdir(join(dir, "blobs"))).toEqual(blobs);
  }
  logged.mockRestore();

  // Creating prs/ is the operator's explicit go-ahead
  await mkdir(join(dir, "prs"));
  expect((await upload(SAMPLE_JPEG)).status).toBe(201);
});
