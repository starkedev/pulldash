import { test, expect } from "bun:test";
import {
  PULLDASH_CLEANUP_ACTION,
  PULLDASH_CLEANUP_HEADER,
} from "../../api/media-id";
import {
  createPrCleanupTracker,
  requestPrMediaCleanup,
  shouldTriggerMergedCleanup,
} from "./media-cleanup";

const VALID_ID = `${"a".repeat(64)}.webp`;

test("shouldTriggerMergedCleanup requires mediaEnabled, merged PR, and at least one media ref", () => {
  const bodyWithMedia = `\`\`\`html-preview\n<img src="pulldash-media://${VALID_ID}"/>\n\`\`\``;

  expect(
    shouldTriggerMergedCleanup({ merged: true, body: bodyWithMedia }, true)
  ).toBe(true);
  expect(
    shouldTriggerMergedCleanup(
      { merged: false, merged_at: "2026-01-01T00:00:00Z", body: bodyWithMedia },
      true
    )
  ).toBe(true);

  // Disabled on server
  expect(
    shouldTriggerMergedCleanup({ merged: true, body: bodyWithMedia }, false)
  ).toBe(false);
  // Open PR
  expect(
    shouldTriggerMergedCleanup({ merged: false, body: bodyWithMedia }, true)
  ).toBe(false);
  // Merged PR without pulldash-media refs
  expect(
    shouldTriggerMergedCleanup({ merged: true, body: "Plain summary" }, true)
  ).toBe(false);
});

test("requestPrMediaCleanup sends DELETE with same-origin action header and swallows errors", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch = (async (
    url: string | URL | Request,
    init?: RequestInit
  ) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;

  const ok = await requestPrMediaCleanup("acme", "app", 42, fakeFetch);
  expect(ok).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe("/api/media/pr/acme/app/42");
  expect(calls[0].init?.method).toBe("DELETE");
  expect(calls[0].init?.headers).toEqual({
    [PULLDASH_CLEANUP_HEADER]: PULLDASH_CLEANUP_ACTION,
  });

  // Invalid inputs never issue network calls
  expect(await requestPrMediaCleanup("acme", "..", 42, fakeFetch)).toBe(false);
  expect(await requestPrMediaCleanup("acme", "app", 0, fakeFetch)).toBe(false);
  expect(calls).toHaveLength(1);

  // Network rejection returns false instead of throwing
  const throwingFetch = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  expect(await requestPrMediaCleanup("acme", "app", 42, throwingFetch)).toBe(
    false
  );
});

test("createPrCleanupTracker claims each PR at most once case-insensitively", () => {
  const tracker = createPrCleanupTracker();
  expect(tracker.claim("Acme", "App", 10)).toBe(true);
  expect(tracker.claim("acme", "app", 10)).toBe(false);
  expect(tracker.claim("acme", "app", 11)).toBe(true);
});
