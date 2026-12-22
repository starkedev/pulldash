// ============================================================================
// Rich HTML Preview Block Extraction & Sandboxed srcDoc Builder
// ============================================================================
// Supports opt-in fenced ```html-preview and ```pr-html blocks in PR bodies
// (including when wrapped inside <details><summary>...</summary>...</details>
// so github.com stays tidy), rendered inside a strictly sandboxed iframe.

import {
  isMediaId,
  isVideoMediaId,
  PULLDASH_MEDIA_SCHEME,
} from "../../api/media-id";
import type { PreviewMediaItem, PreviewMediaState } from "./preview-media";

export type HtmlPreviewLang = "html-preview" | "pr-html";
export type PreviewTheme = "dark" | "light";

export type MarkdownSegment =
  | {
      type: "markdown";
      content: string;
    }
  | {
      type: "html-preview";
      lang: HtmlPreviewLang;
      html: string;
      title?: string;
      wrappedInDetails: boolean;
    };

export interface ExtractedHtmlPreviewBlock {
  lang: HtmlPreviewLang;
  html: string;
  title?: string;
  wrappedInDetails: boolean;
}

/**
 * Strict iframe sandbox policy:
 * NEVER combine "allow-same-origin" with "allow-scripts" — doing so would let
 * untrusted PR HTML access Pulldash's origin and localStorage GitHub tokens.
 */
export const HTML_PREVIEW_SANDBOX = "allow-scripts" as const;

export const HTML_PREVIEW_MIN_HEIGHT = 48;
export const HTML_PREVIEW_MAX_HEIGHT = 4000;
export const HTML_PREVIEW_RESIZE_EVENT =
  "pulldash:html-preview:resize" as const;
/** Sent by a new preview document, with the MessagePort it listens on. */
export const HTML_PREVIEW_READY_EVENT = "pulldash:html-preview:ready" as const;

const PREVIEW_LANGS = new Set<string>(["html-preview", "pr-html"]);

export function isHtmlPreviewLang(
  lang: string | null | undefined
): lang is HtmlPreviewLang {
  if (!lang) return false;
  return PREVIEW_LANGS.has(lang.trim().toLowerCase());
}

/**
 * Parse an optional title from a fenced code block's info string metadata,
 * e.g. `html-preview title="ARCTIC Walkthrough"` or `pr-html title='Diagram'`.
 */
export function parsePreviewTitleFromMeta(
  meta: string | null | undefined
): string | undefined {
  if (!meta) return undefined;
  const trimmed = meta.trim();
  if (!trimmed) return undefined;

  const quotedMatch = trimmed.match(/title\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (quotedMatch) {
    const value = (quotedMatch[1] ?? quotedMatch[2] ?? "").trim();
    return value || undefined;
  }

  const unquotedMatch = trimmed.match(/title\s*=\s*([^\s]+)/i);
  if (unquotedMatch) {
    const value = unquotedMatch[1].trim();
    return value || undefined;
  }

  return undefined;
}

interface RawFenceBlock {
  startLine: number;
  endLine: number;
  lang: HtmlPreviewLang;
  meta: string;
  html: string;
}

/**
 * Scan markdown line-by-line for CommonMark fenced code blocks (backticks or
 * tildes) and return only top-level `html-preview` / `pr-html` blocks.
 * Properly skips fences nested inside outer non-preview code fences.
 */
function findPreviewFences(lines: string[]): RawFenceBlock[] {
  const blocks: RawFenceBlock[] = [];

  let activeFence: {
    char: "`" | "~";
    length: number;
    startLine: number;
    lang: HtmlPreviewLang | null;
    meta: string;
    contentLines: string[];
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (!activeFence) {
      const openMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (!openMatch) continue;

      const fenceChars = openMatch[1];
      const fenceChar = fenceChars[0] as "`" | "~";
      const infoString = openMatch[2].trim();

      // CommonMark: backtick info strings cannot contain backticks
      if (fenceChar === "`" && infoString.includes("`")) {
        continue;
      }

      const [rawLang = "", ...rest] = infoString.split(/\s+/);
      const lang = isHtmlPreviewLang(rawLang)
        ? (rawLang.toLowerCase() as HtmlPreviewLang)
        : null;

      activeFence = {
        char: fenceChar,
        length: fenceChars.length,
        startLine: i,
        lang,
        meta: rest.join(" "),
        contentLines: [],
      };
      continue;
    }

    // Check for closing fence: same char, at least as long, only trailing spaces
    const closeRegex = new RegExp(
      `^[ \\t]{0,3}${activeFence.char}{${activeFence.length},}[ \\t]*$`
    );
    if (closeRegex.test(line)) {
      if (activeFence.lang) {
        blocks.push({
          startLine: activeFence.startLine,
          endLine: i,
          lang: activeFence.lang,
          meta: activeFence.meta,
          html: activeFence.contentLines.join("\n"),
        });
      }
      activeFence = null;
      continue;
    }

    if (activeFence.lang) {
      activeFence.contentLines.push(line);
    }
  }

  return blocks;
}

interface DetailsWrapper {
  startLine: number;
  endLine: number;
  summary?: string;
}

/**
 * Check if a fence block is the sole content inside a `<details>...</details>`
 * wrapper (ignoring blank lines and an optional `<summary>...</summary>`).
 * When true, returns the outer line bounds and summary text so Pulldash can
 * unwrap the `<details>` and render the live preview card open with that title.
 */
function findEnclosingDetailsWrapper(
  lines: string[],
  fenceStart: number,
  fenceEnd: number,
  minStartLine: number
): DetailsWrapper | null {
  // Scan backwards for optional <summary>...</summary> and opening <details...>
  let cursor = fenceStart - 1;
  while (cursor >= minStartLine && lines[cursor].trim() === "") {
    cursor--;
  }

  let summary: string | undefined;
  let openDetailsLine = -1;

  // Check if `<details><summary>...</summary>` is on a single line, or across lines
  if (cursor >= minStartLine) {
    const trimmed = lines[cursor].trim();

    // Case 1: single line `<details ...><summary>Title</summary>`
    const combinedMatch = trimmed.match(
      /^<details(?:\s[^>]*)?>\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>$/i
    );
    if (combinedMatch) {
      openDetailsLine = cursor;
      summary = stripHtmlTags(combinedMatch[1]).trim() || undefined;
    } else if (/^<details(?:\s[^>]*)?>$/i.test(trimmed)) {
      // Case 2: `<details>` with no summary
      openDetailsLine = cursor;
    } else if (/<\/summary>$/i.test(trimmed)) {
      // Case 3: `<summary>...</summary>` (single or multi-line), preceded by `<details>`
      const summaryLines: string[] = [];
      let sCursor = cursor;
      let foundSummaryOpen = false;
      while (sCursor >= minStartLine) {
        const sLine = lines[sCursor].trim();
        summaryLines.unshift(sLine);
        if (/^<summary(?:\s[^>]*)?>/i.test(sLine)) {
          foundSummaryOpen = true;
          break;
        }
        // Handle `<details><summary>...` spanning multiple lines
        if (/^<details(?:\s[^>]*)?>\s*<summary(?:\s[^>]*)?>/i.test(sLine)) {
          openDetailsLine = sCursor;
          foundSummaryOpen = true;
          break;
        }
        sCursor--;
      }

      if (!foundSummaryOpen) return null;

      const joinedSummary = summaryLines.join(" ");
      const summaryMatch = joinedSummary.match(
        /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i
      );
      summary = summaryMatch
        ? stripHtmlTags(summaryMatch[1]).trim() || undefined
        : undefined;

      if (openDetailsLine === -1) {
        let dCursor = sCursor - 1;
        while (dCursor >= minStartLine && lines[dCursor].trim() === "") {
          dCursor--;
        }
        if (
          dCursor >= minStartLine &&
          /^<details(?:\s[^>]*)?>$/i.test(lines[dCursor].trim())
        ) {
          openDetailsLine = dCursor;
        }
      }
    }
  }

  if (openDetailsLine === -1) return null;

  // Scan forwards past blank lines for closing `</details>`
  let closeCursor = fenceEnd + 1;
  while (closeCursor < lines.length && lines[closeCursor].trim() === "") {
    closeCursor++;
  }

  if (
    closeCursor >= lines.length ||
    !/^<\/details>$/i.test(lines[closeCursor].trim())
  ) {
    return null;
  }

  return {
    startLine: openDetailsLine,
    endLine: closeCursor,
    summary,
  };
}

function stripHtmlTags(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

/**
 * Split raw markdown into ordered markdown and opt-in `html-preview` / `pr-html`
 * segments. Preserves all surrounding markdown intact and unwraps `<details>`
 * blocks that exist solely to hide a preview block on github.com.
 */
export function extractHtmlPreviewSegments(
  markdown: string
): MarkdownSegment[] {
  if (!markdown) return [];

  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const fences = findPreviewFences(lines);

  if (fences.length === 0) {
    return [{ type: "markdown", content: markdown }];
  }

  const segments: MarkdownSegment[] = [];
  let cursorLine = 0;

  for (const fence of fences) {
    const detailsWrapper = findEnclosingDetailsWrapper(
      lines,
      fence.startLine,
      fence.endLine,
      cursorLine
    );

    const blockStart = detailsWrapper
      ? detailsWrapper.startLine
      : fence.startLine;
    const blockEnd = detailsWrapper ? detailsWrapper.endLine : fence.endLine;

    if (blockStart > cursorLine) {
      const mdChunk = lines.slice(cursorLine, blockStart).join("\n");
      if (mdChunk.trim().length > 0) {
        segments.push({ type: "markdown", content: mdChunk });
      }
    }

    const metaTitle = parsePreviewTitleFromMeta(fence.meta);
    const title = metaTitle ?? detailsWrapper?.summary;

    segments.push({
      type: "html-preview",
      lang: fence.lang,
      html: fence.html,
      title,
      wrappedInDetails: detailsWrapper !== null,
    });

    cursorLine = blockEnd + 1;
  }

  if (cursorLine < lines.length) {
    const remaining = lines.slice(cursorLine).join("\n");
    if (remaining.trim().length > 0) {
      segments.push({ type: "markdown", content: remaining });
    }
  }

  return shareLinkReferenceDefinitions(segments);
}

// `[label]: destination`, not a footnote (`[^1]: text`).
const LINK_REFERENCE_DEFINITION = /^ {0,3}\[(?!\^)[^\]]+\]:\s*\S/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Each markdown segment renders on its own, so a reference link
 * (`[text][ref]`) in one segment wouldn't see a `[ref]: url` defined in
 * another. Append every segment's definitions (outside code fences) to each
 * segment: they render nothing, and the first definition of a label wins. A
 * fence left open at a segment's end is closed first, or it would swallow the
 * appended definitions as code.
 */
function shareLinkReferenceDefinitions(
  segments: MarkdownSegment[]
): MarkdownSegment[] {
  const definitions: string[] = [];
  const openFences = new Map<MarkdownSegment, string>();
  for (const segment of segments) {
    if (segment.type !== "markdown") continue;
    let fence: string | null = null;
    for (const line of segment.content.split("\n")) {
      const open = line.match(FENCE_OPEN)?.[1];
      if (fence) {
        if (open && open[0] === fence[0] && open.length >= fence.length) {
          fence = null;
        }
      } else if (open) {
        fence = open;
      } else if (LINK_REFERENCE_DEFINITION.test(line)) {
        definitions.push(line);
      }
    }
    if (fence) openFences.set(segment, fence);
  }
  if (definitions.length === 0) return segments;
  const suffix = "\n\n" + definitions.join("\n");
  return segments.map((segment) => {
    if (segment.type !== "markdown") return segment;
    const fence = openFences.get(segment);
    const content = fence ? `${segment.content}\n${fence}` : segment.content;
    return { ...segment, content: content + suffix };
  });
}

/**
 * Convenience helper returning only the extracted preview blocks in order.
 */
export function extractHtmlPreviewBlocks(
  markdown: string
): ExtractedHtmlPreviewBlock[] {
  return extractHtmlPreviewSegments(markdown)
    .filter(
      (seg): seg is Extract<MarkdownSegment, { type: "html-preview" }> =>
        seg.type === "html-preview"
    )
    .map(({ lang, html, title, wrappedInDetails }) => ({
      lang,
      html,
      title,
      wrappedInDetails,
    }));
}

export function clampPreviewHeight(height: number): number {
  if (!Number.isFinite(height)) return HTML_PREVIEW_MIN_HEIGHT;
  return Math.min(
    HTML_PREVIEW_MAX_HEIGHT,
    Math.max(HTML_PREVIEW_MIN_HEIGHT, Math.ceil(height))
  );
}

/**
 * Defensive CSP for sandboxed PR HTML previews.
 * Allows self-contained inline styles, inline scripts, inline SVG, canvas,
 * and data:/https:/blob: images/media (blob: URLs are made inside the
 * frame, for Pulldash-hosted PR media) while blocking network exfiltration (fetch, XHR,
 * WebSockets, form submission, external scripts).
 */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src data: https: blob:",
  "font-src data: https:",
  "media-src data: https: blob:",
].join("; ");

const MEDIA_REF_PATTERN = new RegExp(
  `${PULLDASH_MEDIA_SCHEME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([0-9a-f]{64}\\.(?:png|jpg|webp|gif|mp4|webm))(?![a-zA-Z0-9._-])`,
  "g"
);

const TRANSPARENT_PIXEL_DATA_URI =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

function escapeSvgText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Self-contained SVG data URI shown for unavailable or post-merge cleaned-up
 * image refs inside sandboxed previews.
 */
export function buildUnavailableMediaDataUri(
  label = "Media unavailable"
): string {
  const safeLabel = escapeSvgText(label);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="120" viewBox="0 0 480 120"><rect width="480" height="120" rx="8" fill="#1f242c" stroke="#30363d"/><text x="240" y="65" fill="#8b949e" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="14" text-anchor="middle">${safeLabel}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Extract unique, strictly validated media IDs referenced via
 * `pulldash-media://<64-hex>.<ext>` in an HTML preview block.
 */
export function extractMediaRefs(html: string): string[] {
  if (!html || !html.includes(PULLDASH_MEDIA_SCHEME)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];

  for (const match of html.matchAll(MEDIA_REF_PATTERN)) {
    const id = match[1];
    if (!isMediaId(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }

  return ids;
}

const PENDING_MEDIA_MARK = "#pulldash-media-";

/**
 * Stand-in for media that is still loading: a transparent pixel (or an empty
 * video), tagged with the ID so the bridge script can find and replace it.
 */
function pendingMediaSrc(id: string): string {
  const src = isVideoMediaId(id) ? "data:," : TRANSPARENT_PIXEL_DATA_URI;
  return `${src}${PENDING_MEDIA_MARK}${id}`;
}

/**
 * Replace validated `pulldash-media://<id>` references inside raw preview HTML
 * with placeholders. The bridge script fills them in as media arrives, so a
 * late item never reloads the iframe (which would restart media already
 * showing).
 */
export function rewriteMediaRefs(html: string): string {
  if (!html || !html.includes(PULLDASH_MEDIA_SCHEME)) return html;
  return html.replace(MEDIA_REF_PATTERN, (_match, id: string) =>
    pendingMediaSrc(id)
  );
}

/**
 * What to put in place of each placeholder, for the referenced `ids` that have
 * settled. Media is looked up under `mediaPath`, the viewed PR's own URL
 * prefix; without one, none is available. Failed images get a label; for video,
 * the header badge says why.
 */
export function previewMediaItems(
  ids: string[],
  mediaPath: string | null | undefined,
  media: PreviewMediaState,
  unavailableLabel?: string
): PreviewMediaItem[] {
  return ids.flatMap((id) => {
    const placeholder = pendingMediaSrc(id);
    if (mediaPath) {
      const blob = media.resolved.get(mediaPath + id);
      if (blob) return { placeholder, media: blob };
      if (!media.failed.has(mediaPath + id)) return [];
    }
    return {
      placeholder,
      media: isVideoMediaId(id)
        ? ""
        : buildUnavailableMediaDataUri(unavailableLabel),
    };
  });
}

function buildBaseThemeStyles(): string {
  return `<style data-pulldash-base>
:root,
:root[data-theme="dark"] {
  color-scheme: dark;
  --pd-bg: #171717;
  --pd-surface: #212121;
  --pd-fg: #f5f5f5;
  --pd-muted: #a3a3a3;
  --pd-border: rgba(255, 255, 255, 0.12);
  --pd-accent: #60a5fa;
  --bg: var(--pd-bg);
  --surface: var(--pd-surface);
  --fg: var(--pd-fg);
  --muted: var(--pd-muted);
  --border: var(--pd-border);
  --accent: var(--pd-accent);
}
:root[data-theme="light"] {
  color-scheme: light;
  --pd-bg: #ffffff;
  --pd-surface: #f6f8fa;
  --pd-fg: #1f2328;
  --pd-muted: #59636e;
  --pd-border: rgba(31, 35, 40, 0.15);
  --pd-accent: #0969da;
  --bg: var(--pd-bg);
  --surface: var(--pd-surface);
  --fg: var(--pd-fg);
  --muted: var(--pd-muted);
  --border: var(--pd-border);
  --accent: var(--pd-accent);
}
*, *::before, *::after {
  box-sizing: border-box;
}
html {
  margin: 0;
  padding: 0;
  height: auto;
  background: var(--pd-bg);
  color: var(--pd-fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body {
  margin: 0;
  padding: 16px;
  height: auto;
  background: transparent;
  color: inherit;
  overflow-x: auto;
  /* Only scroll when the frame hits its cap or resizing grows the content.
     Otherwise unmeasured body margins could show a stray scrollbar. */
  overflow-y: hidden;
}
#__pulldash_preview_root__ {
  display: flow-root;
}
img, svg, canvas, video {
  max-width: 100%;
}
</style>`;
}

function buildBridgeScript(frameId: string): string {
  const safeFrameId = JSON.stringify(frameId);
  const resizeEvent = JSON.stringify(HTML_PREVIEW_RESIZE_EVENT);
  const readyEvent = JSON.stringify(HTML_PREVIEW_READY_EVENT);

  return `<script data-pulldash-bridge>
(function () {
  var frameId = ${safeFrameId};
  var maxHeight = ${HTML_PREVIEW_MAX_HEIGHT};
  var lastHeight = -1;
  var lastViewport = -1;
  var lastOverflow = "";

  function measureHeight() {
    var root = document.getElementById("__pulldash_preview_root__");
    var body = document.body;
    if (!body || !body.getClientRects().length) return 0;

    if (root) {
      var style = window.getComputedStyle(body);
      var padTop = parseFloat(style.paddingTop) || 0;
      var padBottom = parseFloat(style.paddingBottom) || 0;
      var rect = root.getBoundingClientRect();
      return Math.ceil(Math.max(rect.height, root.scrollHeight) + padTop + padBottom);
    }

    var bodyRect = body.getBoundingClientRect();
    return Math.ceil(Math.max(bodyRect.height, body.scrollHeight, body.offsetHeight));
  }

  function postHeight() {
    var viewport = window.innerHeight;
    if (!viewport) return; // No layout yet, or the frame is hidden.
    var h = measureHeight();
    if (!h) return;
    // A 100vh child plus padding outgrows every height we request. If the
    // parent applied our last request and the excess is unchanged, scroll
    // inside the frame until the content changes independently.
    var followsFrame = viewport === lastHeight && h > viewport &&
      h - viewport === lastHeight - lastViewport;
    // Set only on change, since the style write is itself a body mutation.
    var overflow = h > maxHeight || followsFrame ? "auto" : "hidden";
    if (document.body && overflow !== lastOverflow) {
      lastOverflow = overflow;
      document.body.style.overflowY = overflow;
    }
    if (!followsFrame && h !== lastHeight) {
      lastViewport = viewport;
      lastHeight = h;
      window.parent.postMessage({ type: ${resizeEvent}, frameId: frameId, height: h }, "*");
    }
  }

  var mediaMark = ${JSON.stringify(PENDING_MEDIA_MARK)};
  // Placeholder -> src, for the media received so far
  var sources = Object.create(null);

  function fillText(text, swaps) {
    if (text.indexOf(mediaMark) === -1 && text.indexOf("blob:") === -1) return text;
    for (var from in swaps) text = text.split(from).join(swaps[from]);
    return text;
  }

  // Swap settled media into an element still holding a placeholder. Elements
  // without one are left alone, so media that is already showing keeps going.
  function fillElement(el, swaps) {
    var changed = false;
    Array.prototype.forEach.call(el.attributes, function (attr) {
      var next = fillText(attr.value, swaps);
      if (next === attr.value) return;
      attr.value = next;
      changed = true;
    });
    if (el.tagName === "STYLE") {
      var css = fillText(el.textContent, swaps);
      if (css !== el.textContent) el.textContent = css;
    }
    // A <video> doesn't retry on its own when one of its <source>s changes
    var player = el.parentNode;
    if (changed && el.tagName === "SOURCE" && player && player.load && !player.readyState) {
      player.load();
    }
  }

  function fillTree(root, swaps) {
    if (!root.querySelectorAll) return;
    if (root.attributes) fillElement(root, swaps);
    Array.prototype.forEach.call(root.querySelectorAll("*"), function (el) {
      fillElement(el, swaps);
    });
  }

  function receiveMedia(items) {
    if (!Array.isArray(items)) return;
    var swaps = Object.create(null);
    var replaced = [];
    items.forEach(function (item) {
      if (!item || typeof item.placeholder !== "string") return;
      if (item.placeholder.indexOf(mediaMark) === -1) return;
      var isBlob = item.media instanceof Blob;
      if (!isBlob && typeof item.media !== "string") return;
      var src = isBlob ? URL.createObjectURL(item.media) : item.media;
      var previous = sources[item.placeholder];
      if (previous && previous.indexOf("blob:") === 0) {
        swaps[previous] = src;
        replaced.push(previous);
      }
      swaps[item.placeholder] = sources[item.placeholder] = src;
    });
    fillTree(document, swaps);
    // The rest are freed with this document
    replaced.forEach(function (url) {
      URL.revokeObjectURL(url);
    });
  }

  function applyTheme(theme) {
    if (theme !== "light" && theme !== "dark") return;
    var el = document.documentElement;
    el.setAttribute("data-theme", theme);
    el.classList.toggle("dark", theme === "dark");
    el.classList.toggle("light", theme === "light");
    postHeight();
  }

  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(function () {
      postHeight();
    });
    if (document.body) ro.observe(document.body);
    var rootEl = document.getElementById("__pulldash_preview_root__");
    if (rootEl) ro.observe(rootEl);
  }

  if (typeof MutationObserver !== "undefined" && document.body) {
    var mo = new MutationObserver(function (records) {
      // A script may insert a placeholder later, e.g. an image carousel
      records.forEach(function (record) {
        if (record.type === "attributes") fillElement(record.target, sources);
        else Array.prototype.forEach.call(record.addedNodes, function (node) {
          fillTree(node, sources);
        });
      });
      postHeight();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true });
  }

  window.addEventListener("load", postHeight);
  window.addEventListener("resize", postHeight);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(postHeight).catch(function () {});
  }
  requestAnimationFrame(postHeight);
  postHeight();

  // Last, so messages only come once everything above is in place. Only the
  // parent gets the other end of this channel, so only it can send any.
  var channel = new MessageChannel();
  channel.port1.onmessage = function (event) {
    if (!event.data) return;
    applyTheme(event.data.theme);
    receiveMedia(event.data.media);
  };
  window.parent.postMessage({ type: ${readyEvent}, frameId: frameId }, "*", [channel.port2]);
})();
</script>`;
}

/**
 * An unguessable ID for one preview document. It is only written into that
 * document, so another page in the frame can't answer in its name, unless the
 * document's own script passes the ID on.
 */
export function createPreviewFrameId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
    n.toString(36)
  ).join("-");
}

/**
 * Build a complete, self-contained HTML document for `<iframe srcDoc>`.
 * Supports both HTML fragments and full `<!doctype html><html>...</html>` docs.
 */
export function buildHtmlPreviewSrcDoc(
  rawHtml: string,
  options: { frameId: string; theme: PreviewTheme }
): string {
  const { frameId, theme } = options;
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
  const baseStyles = buildBaseThemeStyles();
  const bridgeScript = buildBridgeScript(frameId);

  // The trusted prefix (doctype, themed <html>, CSP, base styles) always comes
  // before any author markup. Never search the author's HTML for an insertion
  // point: a commented-out `<head>` or an early `<script src>` would escape the
  // CSP. Author doctype/<html>/<head> tags that follow are ignored or merged by
  // the HTML parser, and a second CSP can only tighten the policy.
  const trustedPrefix = [
    "<!doctype html>",
    `<html lang="en" data-theme="${theme}" class="${theme}">`,
    "<head>",
    cspMeta,
    '<meta charset="UTF-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    baseStyles,
    "</head>",
  ];

  const isFullDocument = /<!doctype\s+html|<html[\s>]/i.test(rawHtml);

  if (!isFullDocument) {
    return [
      ...trustedPrefix,
      "<body>",
      `<div id="__pulldash_preview_root__">${rawHtml}</div>`,
      bridgeScript,
      "</body>",
      "</html>",
    ].join("\n");
  }

  // Full document: appended as-is after the trusted head; the bridge goes last,
  // which the parser places inside <body> even after `</html>`.
  return [...trustedPrefix, rawHtml, bridgeScript].join("\n");
}
