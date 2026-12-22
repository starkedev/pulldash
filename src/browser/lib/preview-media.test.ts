import { test, expect } from "bun:test";
import { extractMediaRefs } from "./html-preview";
import {
  createPreviewMediaLoader,
  createPreviewMediaSender,
  NO_PREVIEW_MEDIA,
  type PreviewMediaState,
} from "./preview-media";

const A = `${"a".repeat(64)}.png`;
const B = `${"b".repeat(64)}.webm`;

/** A loader whose fetches settle only when the test says so. */
function makeLoader() {
  let state: PreviewMediaState = NO_PREVIEW_MEDIA;
  const requests: Array<{
    id: string;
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
        requests.push({ id: url.replace("/api/media/", ""), signal, settle });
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
  expect(requests.map((r) => r.id)).toEqual([B, A]);

  await respond(1, new Response("png"));
  expect([...state().resolved.keys()]).toEqual([A]);
  expect(await state().resolved.get(A)!.text()).toBe("png");
  expect(state().failed.size).toBe(0);

  await respond(0, new Response(null, { status: 404 }));
  expect([...state().resolved.keys()]).toEqual([A]);
  expect([...state().failed]).toEqual([B]);
});

test("editing preview text without changing its media keeps the loaded media", async () => {
  const { loader, requests, respond, state } = makeLoader();
  const image = `<img src="pulldash-media://${A}">`;
  loader.sync(extractMediaRefs(`<p>Before</p>${image}`));
  await respond(0, new Response("png"));
  const loaded = state();

  loader.sync(extractMediaRefs(`<p>After</p>${image}`));
  expect(state()).toBe(loaded);

  // Adding media loads only the new item
  loader.sync(
    extractMediaRefs(`<video src="pulldash-media://${B}"></video>${image}`)
  );
  expect(requests.map((r) => r.id)).toEqual([A, B]);
  expect(state()).toBe(loaded);
});

test("media dropped from the preview is aborted, released, and ignored if it still arrives", async () => {
  const { loader, requests, respond, state } = makeLoader();
  loader.sync([A, B]);
  loader.sync([A]);
  expect(requests[1].signal.aborted).toBe(true);

  // B arrives after it was dropped, ahead of A
  requests[1].settle(new Response("webm"));
  await respond(0, new Response("png"));
  expect([...state().resolved.keys()]).toEqual([A]);

  loader.sync([]);
  expect(state()).toEqual(NO_PREVIEW_MEDIA);

  loader.sync([A]);
  loader.dispose();
  expect(requests[2].signal.aborted).toBe(true);
});

test("each preview document gets each item once, whichever of the two is ready first", () => {
  const makePort = () => {
    const received: unknown[] = [];
    return {
      received,
      closed: false,
      postMessage: (items: unknown) => received.push(items),
      close() {
        this.closed = true;
      },
    };
  };
  const a = { placeholder: "a", media: new Blob(["png"]) };
  const b = { placeholder: "b", media: "" };
  const sender = createPreviewMediaSender();

  // Media first, then the document; then another item
  sender.update([a]);
  const first = makePort();
  sender.connect(first);
  sender.update([a, b]);
  sender.update([a, b]);
  expect(first.received).toEqual([[a], [b]]);

  // An edit replaces the document: the old one gets nothing more, and the new
  // one gets everything already held
  sender.disconnect();
  expect(first.closed).toBe(true);
  const c = { placeholder: "c", media: "" };
  sender.update([a, c]);
  const second = makePort();
  sender.connect(second);
  expect(second.received).toEqual([[a, c]]);
  expect(first.received).toHaveLength(2);
});
