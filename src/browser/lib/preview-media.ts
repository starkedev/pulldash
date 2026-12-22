// ============================================================================
// Loader for Self-Hosted `pulldash-media://` Assets in HTML Previews
// ============================================================================

export interface PreviewMediaState {
  resolved: ReadonlyMap<string, Blob>;
  /** Media IDs that could not be loaded, e.g. cleaned up after merge */
  failed: ReadonlySet<string>;
}

export const NO_PREVIEW_MEDIA: PreviewMediaState = {
  resolved: new Map(),
  failed: new Set(),
};

/**
 * Fetch a preview's media from the parent window, which carries same-origin
 * auth cookies. `onChange` gets the new state as each item settles. `sync` only
 * touches IDs that were added or removed, so media that stays referenced is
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
    for (const [id, item] of items) {
      if (item.blob) resolved.set(id, item.blob);
      else if (item.failed) failed.add(id);
    }
    onChange({ resolved, failed });
  };

  const load = async (id: string, item: Item) => {
    let blob: Blob | undefined;
    try {
      const res = await fetchMedia(`/api/media/${id}`, {
        signal: item.abort.signal,
      });
      if (res.ok) blob = await res.blob();
    } catch {
      // Unreachable or aborted: shown as unavailable unless dropped below
    }
    if (items.get(id) !== item) return; // Dropped while loading
    item.blob = blob;
    item.failed = !blob;
    publish();
  };

  const drop = (id: string, item: Item) => {
    items.delete(id);
    item.abort.abort();
  };

  return {
    sync(ids: string[]) {
      const wanted = new Set(ids);
      let dropped = false;
      for (const [id, item] of items) {
        if (wanted.has(id)) continue;
        drop(id, item);
        dropped = true;
      }
      if (dropped) publish();
      for (const id of wanted) {
        if (items.has(id)) continue;
        const item: Item = { abort: new AbortController() };
        items.set(id, item);
        void load(id, item);
      }
    },
    dispose() {
      for (const [id, item] of items) drop(id, item);
    },
  };
}

/** A settled item for the preview frame: its media, or a stand-in `src`. */
export interface PreviewMediaItem {
  placeholder: string;
  media: Blob | string;
}

/**
 * Hand settled media to the preview document. The frame can't load the parent's
 * `blob:` URLs (its origin is opaque), so it gets the Blobs and makes its own.
 * They go through a port that document sent us, never to the frame's window,
 * which may have navigated to another page. Each document gets each item once,
 * whether the item or the document is ready first.
 */
export function createPreviewMediaSender() {
  let port: Pick<MessagePort, "postMessage" | "close"> | null = null;
  let items: PreviewMediaItem[] = [];
  let sent = new Set<string>();

  const flush = () => {
    const unsent = items.filter((item) => !sent.has(item.placeholder));
    if (!port || unsent.length === 0) return;
    port.postMessage(unsent);
    for (const item of unsent) sent.add(item.placeholder);
  };
  const disconnect = () => {
    port?.close();
    port = null;
    sent = new Set();
  };

  return {
    /** A new preview document is listening. */
    connect(next: Pick<MessagePort, "postMessage" | "close">) {
      disconnect();
      port = next;
      flush();
    },
    /** The document is being replaced: send it nothing more. */
    disconnect,
    update(next: PreviewMediaItem[]) {
      items = next;
      flush();
    },
  };
}
