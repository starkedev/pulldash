import { test, expect } from "bun:test";
import { extractMediaRefs, previewMediaItems } from "./html-preview";
import {
  createPreviewFrameChannel,
  createPreviewMediaLoader,
  NO_PREVIEW_MEDIA,
  type PreviewMediaState,
} from "./preview-media";

const PR = "/api/media/pr/acme/app/1/";
const idA = `${"a".repeat(64)}.png`;
const idB = `${"b".repeat(64)}.webm`;
const A = PR + idA;
const B = PR + idB;
const png = () =>
  new Response("png", { headers: { "Content-Type": "image/png" } });
const webm = () =>
  new Response("webm", { headers: { "Content-Type": "video/webm" } });

/** A loader whose fetches settle only when the test says so. */
function makeLoader() {
  let state: PreviewMediaState = NO_PREVIEW_MEDIA;
  const requests: Array<{
    url: string;
    signal: AbortSignal;
    settle: (res: Response) => void;
  }> = [];
  let onSettled = () => {};
  const loader = createPreviewMediaLoader(
    (next) => {
      state = next;
      onSettled();
    },
    (url, { signal }) =>
      new Promise((settle) => {
        requests.push({ url, signal, settle });
      })
  );
  return {
    loader,
    requests,
    state: () => state,
    /** Settle a request and wait for the state it publishes. */
    respond(index: number, res: Response) {
      const published = new Promise<void>((r) => (onSettled = r));
      requests[index].settle(res);
      return published;
    },
  };
}

test("each media item is published as soon as it settles, without waiting for the others", async () => {
  const { loader, requests, respond, state } = makeLoader();
  loader.sync([B, A]);
  expect(requests.map((r) => r.url)).toEqual([B, A]);

  await respond(1, png());
  expect([...state().resolved.keys()]).toEqual([A]);
  expect(await state().resolved.get(A)!.text()).toBe("png");
  expect(state().failed.size).toBe(0);

  await respond(0, new Response(null, { status: 404 }));
  expect([...state().resolved.keys()]).toEqual([A]);
  expect([...state().failed]).toEqual([B]);
});

test("editing preview text without changing its media keeps the loaded media", async () => {
  const { loader, requests, respond, state } = makeLoader();
  const urls = (html: string) => extractMediaRefs(html).map((id) => PR + id);
  const image = `<img src="pulldash-media://${idA}">`;
  loader.sync(urls(`<p>Before</p>${image}`));
  await respond(0, png());
  const loaded = state();

  loader.sync(urls(`<p>After</p>${image}`));
  expect(state()).toBe(loaded);

  // Adding media loads only the new item
  loader.sync(urls(`<video src="pulldash-media://${idB}"></video>${image}`));
  expect(requests.map((r) => r.url)).toEqual([A, B]);
  expect(state()).toBe(loaded);
});

test("media dropped from the preview is aborted, released, and ignored if it still arrives", async () => {
  const { loader, requests, respond, state } = makeLoader();
  loader.sync([A, B]);
  loader.sync([A]);
  expect(requests[1].signal.aborted).toBe(true);

  // B arrives after it was dropped, ahead of A
  requests[1].settle(webm());
  await respond(0, png());
  expect([...state().resolved.keys()]).toEqual([A]);

  loader.sync([]);
  expect(state()).toEqual(NO_PREVIEW_MEDIA);

  loader.sync([A]);
  loader.dispose();
  expect(requests[2].signal.aborted).toBe(true);
});

test("only the media itself counts as loaded, not a page answering in its place", async () => {
  const { loader, respond, state } = makeLoader();
  loader.sync([A, B]);
  const headers = { "Content-Type": "text/html; charset=utf-8" };
  await respond(0, new Response("<!doctype html>", { headers }));
  await respond(1, png());
  expect(state()).toEqual({ resolved: new Map(), failed: new Set([A, B]) });
});

test("a preview moving to another PR doesn't reuse media loaded for the previous one", async () => {
  const other = "/api/media/pr/acme/app/2/";
  const { loader, requests, respond, state } = makeLoader();
  loader.sync([A]);
  await respond(0, png());
  expect(previewMediaItems([idA], PR, state())[0].media).toBeInstanceOf(Blob);

  // Even before the loader has caught up with the move
  expect(previewMediaItems([idA], other, state())).toEqual([]);
  loader.sync([other + idA]);
  expect(requests[1].url).toBe(other + idA);
  await respond(1, new Response(null, { status: 404 }));
  expect(previewMediaItems([idA], other, state())[0].media).toBeString();

  // Without a PR there is nothing to load from
  expect(previewMediaItems([idA], null, state())[0].media).toBeString();
});

test("each preview document gets the theme and each item once, whichever side is ready first", () => {
  const makePort = () => {
    const received: unknown[] = [];
    return {
      received,
      closed: false,
      postMessage: (message: unknown) => received.push(message),
      close() {
        this.closed = true;
      },
    };
  };
  const a = { placeholder: "a", media: new Blob(["png"]) };
  const b = { placeholder: "b", media: "" };
  const channel = createPreviewFrameChannel();

  // Media first, then the document; then another item
  channel.setTheme("dark");
  channel.setMedia([a]);
  const first = makePort();
  channel.connect(first);
  channel.setMedia([a, b]);
  channel.setMedia([a, b]);
  channel.setTheme("light");
  const all = [
    { theme: "dark", media: [a] },
    { media: [b] },
    { theme: "light" },
  ];
  expect(first.received).toEqual(all);

  // The preview's own script reloads it: the reloaded document gets everything
  const reloaded = makePort();
  channel.connect(reloaded);
  expect(first.closed).toBe(true);
  expect(reloaded.received).toEqual([{ theme: "light", media: [a, b] }]);

  // An edit loads a new document: the old one gets nothing more, and the new
  // one gets everything already held
  channel.disconnect();
  expect(reloaded.closed).toBe(true);
  const c = { placeholder: "c", media: "" };
  channel.setMedia([a, c]);
  const second = makePort();
  channel.connect(second);
  expect(second.received).toEqual([{ theme: "light", media: [a, c] }]);
  expect(first.received).toEqual(all);
  expect(reloaded.received).toHaveLength(1);
});
