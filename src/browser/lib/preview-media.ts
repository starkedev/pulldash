// ============================================================================
// Loader for Self-Hosted `pulldash-media://` Assets in HTML Previews
// ============================================================================

import { getMediaContentType } from "../../api/media-id";
import type { PreviewTheme } from "./html-preview";

/**
 * Keyed by URL, which names the PR as well as the media: a preview moving to
 * another PR never picks up media loaded for the previous one.
 */
export interface PreviewMediaState {
  resolved: ReadonlyMap<string, Blob>;
  /** Media that could not be loaded, e.g. cleaned up after merge */
  failed: ReadonlySet<string>;
}

export const NO_PREVIEW_MEDIA: PreviewMediaState = {
  resolved: new Map(),
  failed: new Set(),
};

/**
 * Fetch a preview's media from the parent window, which carries same-origin
 * auth cookies. `onChange` gets the new state as each item settles. `sync` only
 * touches URLs that were added or removed, so media that stays referenced is
 * never fetched again.
 */
export function createPreviewMediaLoader(
  onChange: (state: PreviewMediaState) => void,
  fetchMedia: (
    url: string,
    init: { signal: AbortSignal }
  ) => Promise<Response> = (url, init) => fetch(url, init)
) {
  interface Item {
    abort: AbortController;
    blob?: Blob;
    failed?: boolean;
  }
  const items = new Map<string, Item>();

  const publish = () => {
    const resolved = new Map<string, Blob>();
    const failed = new Set<string>();
    for (const [url, item] of items) {
      if (item.blob) resolved.set(url, item.blob);
      else if (item.failed) failed.add(url);
    }
    onChange({ resolved, failed });
  };

  const load = async (url: string, item: Item) => {
    let blob: Blob | undefined;
    try {
      const res = await fetchMedia(url, { signal: item.abort.signal });
      // A proxy's login page or a static host's app page also answers 200
      const id = url.slice(url.lastIndexOf("/") + 1);
      const type = res.headers.get("content-type")?.split(";")[0].trim();
      if (res.ok && type === getMediaContentType(id)) blob = await res.blob();
    } catch {
      // Unreachable or aborted: shown as unavailable unless dropped below
    }
    if (items.get(url) !== item) return; // Dropped while loading
    item.blob = blob;
    item.failed = !blob;
    publish();
  };

  const drop = (url: string, item: Item) => {
    items.delete(url);
    item.abort.abort();
  };

  return {
    sync(urls: string[]) {
      const wanted = new Set(urls);
      let dropped = false;
      for (const [url, item] of items) {
        if (wanted.has(url)) continue;
        drop(url, item);
        dropped = true;
      }
      if (dropped) publish();
      for (const url of wanted) {
        if (items.has(url)) continue;
        const item: Item = { abort: new AbortController() };
        items.set(url, item);
        void load(url, item);
      }
    },
    dispose() {
      for (const [url, item] of items) drop(url, item);
    },
  };
}

/** A settled item for the preview frame: its media, or a stand-in `src`. */
export interface PreviewMediaItem {
  placeholder: string;
  media: Blob | string;
}

/** What the preview document is sent; only what changed since last time. */
export interface PreviewFrameMessage {
  theme?: PreviewTheme;
  media?: PreviewMediaItem[];
}

type PreviewPort = Pick<MessagePort, "postMessage" | "close">;

/**
 * Send the theme and settled media to the preview document. The frame can't
 * load the parent's `blob:` URLs (its origin is opaque), so it gets the Blobs
 * and makes its own.
 *
 * Everything goes through a port that document handed us, never to the frame's
 * window: the port dies with the document, so a page the frame navigates to
 * gets nothing. One port is taken per document we load, so such a page can't
 * ask for its own either.
 */
export function createPreviewFrameChannel() {
  let expecting = false;
  let port: PreviewPort | null = null;
  let theme: PreviewTheme | undefined;
  let sentTheme: PreviewTheme | undefined;
  let items: PreviewMediaItem[] = [];
  let sent = new Set<string>();

  const flush = () => {
    if (!port) return;
    const message: PreviewFrameMessage = {};
    if (theme !== sentTheme) message.theme = sentTheme = theme;
    const unsent = items.filter((item) => !sent.has(item.placeholder));
    if (unsent.length > 0) message.media = unsent;
    for (const item of unsent) sent.add(item.placeholder);
    if (message.theme || message.media) port.postMessage(message);
  };

  return {
    /** A new document is loading: drop the previous one, await its port. */
    expectDocument() {
      port?.close();
      port = null;
      sentTheme = undefined;
      sent = new Set();
      expecting = true;
    },
    /** The document is ready. Later ports are refused. */
    connect(next: PreviewPort) {
      if (!expecting) {
        next.close();
        return;
      }
      expecting = false;
      port = next;
      flush();
    },
    setTheme(next: PreviewTheme) {
      theme = next;
      flush();
    },
    setMedia(next: PreviewMediaItem[]) {
      items = next;
      flush();
    },
  };
}
