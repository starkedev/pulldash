import { test, expect } from "bun:test";
import {
  extractHtmlPreviewSegments,
  extractHtmlPreviewBlocks,
  extractMediaRefs,
  previewMediaItems,
  rewriteMediaRefs,
  parsePreviewTitleFromMeta,
  buildHtmlPreviewSrcDoc,
  clampPreviewHeight,
  createPreviewFrameId,
  HTML_PREVIEW_SANDBOX,
  HTML_PREVIEW_CSP,
  HTML_PREVIEW_MIN_HEIGHT,
  HTML_PREVIEW_MAX_HEIGHT,
  HTML_PREVIEW_RESIZE_EVENT,
  HTML_PREVIEW_READY_EVENT,
} from "./html-preview";

test("extractHtmlPreviewSegments returns plain markdown unchanged when no preview blocks exist", () => {
  const md = [
    "## Summary",
    "Hello @aidan",
    "",
    "```html",
    "<div class='plain'>Not a preview</div>",
    "```",
  ].join("\n");

  const segments = extractHtmlPreviewSegments(md);
  expect(segments).toEqual([{ type: "markdown", content: md }]);
  expect(extractHtmlPreviewBlocks(md)).toEqual([]);
});

test("extractHtmlPreviewSegments extracts html-preview and pr-html blocks mixed with markdown", () => {
  const md = [
    "Intro by @aidan",
    "",
    '```html-preview title="ARCTIC Card"',
    "<style>.box { color: red; }</style>",
    '<div class="box">Hello</div>',
    "```",
    "",
    "Middle notes with ![img](https://example.com/a.png)",
    "",
    "~~~PR-HTML title='SVG Chart'",
    '<svg width="20" height="20"><circle cx="10" cy="10" r="8" /></svg>',
    "~~~",
    "",
    "Outro paragraph.",
  ].join("\n");

  const segments = extractHtmlPreviewSegments(md);
  expect(segments).toHaveLength(5);
  expect(segments[0]).toEqual({
    type: "markdown",
    content: "Intro by @aidan\n",
  });
  expect(segments[1]).toEqual({
    type: "html-preview",
    lang: "html-preview",
    html: '<style>.box { color: red; }</style>\n<div class="box">Hello</div>',
    title: "ARCTIC Card",
    wrappedInDetails: false,
  });
  expect(segments[2]).toEqual({
    type: "markdown",
    content: "\nMiddle notes with ![img](https://example.com/a.png)\n",
  });
  expect(segments[3]).toEqual({
    type: "html-preview",
    lang: "pr-html",
    html: '<svg width="20" height="20"><circle cx="10" cy="10" r="8" /></svg>',
    title: "SVG Chart",
    wrappedInDetails: false,
  });
  expect(segments[4]).toEqual({
    type: "markdown",
    content: "\nOutro paragraph.",
  });
});

test("extractHtmlPreviewSegments unwraps <details> wrapping a single preview block and preserves summary title", () => {
  const md = [
    "Before",
    "",
    "<details>",
    "<summary>Visual Walkthrough (HTML Preview)</summary>",
    "",
    "```html-preview",
    "<section>Walkthrough</section>",
    "```",
    "",
    "</details>",
    "",
    "After",
  ].join("\n");

  const segments = extractHtmlPreviewSegments(md);
  expect(segments).toHaveLength(3);
  expect(segments[0]).toEqual({ type: "markdown", content: "Before\n" });
  expect(segments[1]).toEqual({
    type: "html-preview",
    lang: "html-preview",
    html: "<section>Walkthrough</section>",
    title: "Visual Walkthrough (HTML Preview)",
    wrappedInDetails: true,
  });
  expect(segments[2]).toEqual({ type: "markdown", content: "\nAfter" });
});

test("extractHtmlPreviewSegments handles inline <details><summary> and strips inline HTML tags from summary", () => {
  const md = [
    "<details open><summary><strong>Interactive</strong> Diff</summary>",
    "```pr-html",
    "<div>Body</div>",
    "```",
    "</details>",
  ].join("\n");

  const blocks = extractHtmlPreviewBlocks(md);
  expect(blocks).toEqual([
    {
      lang: "pr-html",
      html: "<div>Body</div>",
      title: "Interactive Diff",
      wrappedInDetails: true,
    },
  ]);
});

test("extractHtmlPreviewSegments keeps outer <details> when it contains extra prose alongside the preview", () => {
  const md = [
    "<details>",
    "<summary>Extra Context</summary>",
    "",
    "Some explanatory prose.",
    "",
    "```html-preview",
    "<div>Inside</div>",
    "```",
    "",
    "</details>",
  ].join("\n");

  const segments = extractHtmlPreviewSegments(md);
  expect(segments).toHaveLength(3);
  expect(segments[0].type).toBe("markdown");
  expect(segments[1]).toEqual({
    type: "html-preview",
    lang: "html-preview",
    html: "<div>Inside</div>",
    title: undefined,
    wrappedInDetails: false,
  });
  expect(segments[2]).toEqual({
    type: "markdown",
    content: "\n</details>",
  });
});

test("extractHtmlPreviewSegments ignores html-preview fences nested inside outer non-preview code blocks", () => {
  const md = [
    "````markdown",
    "```html-preview",
    "<div>Documentation example</div>",
    "```",
    "````",
  ].join("\n");

  const segments = extractHtmlPreviewSegments(md);
  expect(segments).toEqual([{ type: "markdown", content: md }]);
  expect(extractHtmlPreviewBlocks(md)).toEqual([]);
});

test("extractHtmlPreviewSegments supports 4-backtick preview fences containing triple backticks", () => {
  const md = [
    "````html-preview",
    "<pre>```js\nconst x = 1;\n```</pre>",
    "````",
  ].join("\n");

  const blocks = extractHtmlPreviewBlocks(md);
  expect(blocks).toHaveLength(1);
  expect(blocks[0].html).toBe("<pre>```js\nconst x = 1;\n```</pre>");
});

test("parsePreviewTitleFromMeta parses quoted and unquoted titles", () => {
  expect(parsePreviewTitleFromMeta('title="Before & After"')).toBe(
    "Before & After"
  );
  expect(parsePreviewTitleFromMeta("title='Demo Card'")).toBe("Demo Card");
  expect(parsePreviewTitleFromMeta("title=Overview")).toBe("Overview");
  expect(parsePreviewTitleFromMeta("foo=bar")).toBeUndefined();
  expect(parsePreviewTitleFromMeta("")).toBeUndefined();
});

test("HTML_PREVIEW_SANDBOX allows scripts without allow-same-origin or top navigation", () => {
  const tokens = HTML_PREVIEW_SANDBOX.split(/\s+/);
  expect(tokens).toContain("allow-scripts");
  expect(tokens).not.toContain("allow-same-origin");
  expect(tokens).not.toContain("allow-top-navigation");
  expect(tokens).not.toContain("allow-forms");
  expect(tokens).not.toContain("allow-popups");
});

test("buildHtmlPreviewSrcDoc wraps HTML fragments with CSP, theme attributes, and resize bridge", () => {
  const doc = buildHtmlPreviewSrcDoc(
    "<style>.hi{color:red}</style><div class='hi'>Hi</div>",
    { frameId: "frame-1", theme: "dark" }
  );

  expect(doc).toContain("<!doctype html>");
  expect(doc).toContain('data-theme="dark"');
  expect(doc).toContain(`content="${HTML_PREVIEW_CSP}"`);
  expect(doc).toContain("default-src 'none'");
  expect(doc).toContain(
    "<div id=\"__pulldash_preview_root__\"><style>.hi{color:red}</style><div class='hi'>Hi</div></div>"
  );
  expect(doc).toContain(HTML_PREVIEW_RESIZE_EVENT);
  expect(doc).toContain(HTML_PREVIEW_READY_EVENT);
  expect(doc).toContain('"frame-1"');
});

test("buildHtmlPreviewSrcDoc injects CSP, theme, and bridge into full HTML documents", () => {
  const fullHtml = [
    "<!DOCTYPE html>",
    "<html>",
    "<head><title>Walkthrough</title></head>",
    "<body><main>Report</main></body>",
    "</html>",
  ].join("\n");

  const doc = buildHtmlPreviewSrcDoc(fullHtml, {
    frameId: "frame-full",
    theme: "light",
  });

  expect(doc).toContain('data-theme="light" class="light"');
  expect(doc).toContain("<title>Walkthrough</title>");
  expect(doc).toContain("<main>Report</main>");
  expect(doc).toContain('"frame-full"');
  expect(doc.indexOf(HTML_PREVIEW_RESIZE_EVENT)).toBeGreaterThan(
    doc.indexOf("<main>Report</main>")
  );
});

test("buildHtmlPreviewSrcDoc puts the CSP before all author markup, even a commented-out <head>", () => {
  const authorHtml = [
    "<!-- <head> -->",
    '<script src="https://evil.example/x.js"></script>',
    "<!DOCTYPE html><html><head></head><body>hi</body></html>",
  ].join("\n");

  const doc = buildHtmlPreviewSrcDoc(authorHtml, {
    frameId: "frame-bypass",
    theme: "dark",
  });

  const cspIndex = doc.indexOf(`content="${HTML_PREVIEW_CSP}"`);
  expect(cspIndex).toBeGreaterThan(-1);
  expect(cspIndex).toBeLessThan(doc.indexOf(authorHtml));
  expect(doc.slice(0, cspIndex)).not.toContain("<!--");
});

test("clampPreviewHeight clamps non-finite, small, and huge values", () => {
  expect(clampPreviewHeight(NaN)).toBe(HTML_PREVIEW_MIN_HEIGHT);
  expect(clampPreviewHeight(10)).toBe(HTML_PREVIEW_MIN_HEIGHT);
  expect(clampPreviewHeight(320.2)).toBe(321);
  expect(clampPreviewHeight(999999)).toBe(HTML_PREVIEW_MAX_HEIGHT);
});

interface FakeElement {
  tagName: string;
  attributes: Array<{ name: string; value: string }>;
  textContent?: string;
  parentNode?: unknown;
}

/** Run the real bridge script against stub window/document objects. */
function runBridge(contentHeight: number, elements: FakeElement[] = []) {
  const srcDoc = buildHtmlPreviewSrcDoc("<p>x</p>", {
    frameId: "f",
    theme: "dark",
  });
  const script = srcDoc.match(
    /<script data-pulldash-bridge>([\s\S]*?)<\/script>/
  )![1];
  const posted: Array<{ data: { type: string }; ports: unknown[] }> = [];
  const parent = {
    postMessage(
      data: { type: string },
      _origin: string,
      ports: unknown[] = []
    ) {
      posted.push({ data, ports });
    },
  };
  const channel = {
    port1: { onmessage: (_event: { data: unknown }) => {} },
    port2: {},
  };
  const revoked: string[] = [];
  let urls = 0;
  const windowEvents: string[] = [];
  const attrs: Record<string, string> = {};
  const body = {
    style: {} as Record<string, string>,
    scrollHeight: contentHeight,
    offsetHeight: contentHeight,
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ height: contentHeight }),
  };
  let onResize = () => {};
  const window = {
    innerHeight: 180,
    parent,
    addEventListener(type: string, listener: () => void) {
      windowEvents.push(type);
      if (type === "resize") onResize = listener;
    },
  };
  const document = {
    body,
    getElementById: () => null,
    querySelectorAll: () => elements,
    documentElement: {
      setAttribute: (k: string, v: string) => (attrs[k] = v),
      classList: { toggle() {} },
    },
  };
  let onMutation: (records: unknown[]) => void = () => {};
  class FakeMutationObserver {
    constructor(fn: (records: unknown[]) => void) {
      onMutation = fn;
    }
    observe() {}
  }
  new Function(
    "window",
    "document",
    "requestAnimationFrame",
    "ResizeObserver",
    "MutationObserver",
    "MessageChannel",
    "URL",
    script
  )(
    window,
    document,
    () => {},
    undefined,
    FakeMutationObserver,
    function () {
      return channel;
    },
    {
      createObjectURL: () => `blob:null/${++urls}`,
      revokeObjectURL: (url: string) => revoked.push(url),
    }
  );
  return {
    attrs,
    body,
    resize(viewport: number, height: number) {
      window.innerHeight = viewport;
      body.scrollHeight = body.offsetHeight = contentHeight = height;
      onResize();
    },
    mutate: (records: unknown[]) => onMutation(records),
    posted,
    channel,
    revoked,
    windowEvents,
    sendMessage: (data: unknown) => channel.port1.onmessage({ data }),
  };
}

test("a 100vh preview stops growing with its frame but still responds to content changes", () => {
  const { resize, body, posted } = runBridge(212);
  const heights = () =>
    posted
      .filter(({ data }) => data.type === HTML_PREVIEW_RESIZE_EVENT)
      .map(({ data }) => data);
  expect(heights()).toHaveLength(1);
  // Hidden frames can report just the padding before layout.
  resize(0, 32);
  expect(heights()).toHaveLength(1);
  body.getClientRects = () => [];
  resize(180, 32);
  expect(heights()).toHaveLength(1);
  body.getClientRects = () => [{}];
  // The parent honored the request. The same 32px padding now overflows again.
  resize(212, 244);
  resize(212, 244);
  expect(heights()).toHaveLength(1);
  expect(body.style.overflowY).toBe("auto");
  resize(212, 540);
  expect(heights().at(-1)).toMatchObject({ height: 540 });
  resize(540, 540);
  expect(body.style.overflowY).toBe("hidden");
  resize(540, 120);
  expect(heights().at(-1)).toMatchObject({ height: 120 });
});

test("a preview scrolls inside the frame once it is taller than the height cap", () => {
  expect(runBridge(300).body.style.overflowY).toBe("hidden");
  expect(runBridge(HTML_PREVIEW_MAX_HEIGHT + 1).body.style.overflowY).toBe(
    "auto"
  );
});

test("the preview takes its theme only from the port it gave its parent", () => {
  const { attrs, windowEvents, sendMessage } = runBridge(300);
  expect(windowEvents).not.toContain("message");
  sendMessage(null);
  sendMessage({ theme: "red" });
  expect(attrs["data-theme"]).toBeUndefined();
  sendMessage({ theme: "light" });
  expect(attrs["data-theme"]).toBe("light");
  expect(createPreviewFrameId()).not.toBe(createPreviewFrameId());
});

test("extractHtmlPreviewSegments resolves a reference link defined after a preview block", () => {
  const segments = extractHtmlPreviewSegments(
    [
      "See [the spec][spec].",
      "",
      "```html-preview",
      "<p>x</p>",
      "```",
      "",
      "[spec]: https://example.com/spec",
      "",
      "```md",
      "[not-a-def]: https://example.com/code",
      "```",
    ].join("\n")
  );
  const markdown = segments.filter((s) => s.type === "markdown");
  expect(markdown).toHaveLength(2);
  for (const segment of markdown) {
    expect(segment.content).toContain("[spec]: https://example.com/spec");
  }
  // A definition-like line inside a code fence is code, not a definition.
  expect(markdown[0].content).not.toContain("[not-a-def]");
});

test("shared reference definitions skip footnotes and never land inside an unclosed fence", () => {
  const segments = extractHtmlPreviewSegments(
    [
      "[a]: https://a.example",
      "[^1]: A footnote.",
      "",
      "```html-preview",
      "<p>x</p>",
      "```",
      "",
      "````ts",
      "const x = 1;",
    ].join("\n")
  );
  const last = segments[segments.length - 1];
  expect(last.type === "markdown" && last.content).toBe(
    "\n````ts\nconst x = 1;\n````\n\n[a]: https://a.example"
  );
});

test("HTML_PREVIEW_CSP allows blob: for both images and media while keeping default-src 'none'", () => {
  expect(HTML_PREVIEW_CSP).toContain("default-src 'none'");
  expect(HTML_PREVIEW_CSP).toContain("img-src data: https: blob:");
  expect(HTML_PREVIEW_CSP).toContain("media-src data: https: blob:");
});

test("extractMediaRefs returns unique validated IDs and ignores traversal or disallowed extensions", () => {
  const imgId = `${"a".repeat(64)}.webp`;
  const vidId = `${"b".repeat(64)}.webm`;
  const html = [
    `<img src="pulldash-media://${imgId}">`,
    `<img src="pulldash-media://${imgId}">`,
    `<video src="pulldash-media://${vidId}"></video>`,
    `<img src="pulldash-media://../etc/passwd">`,
    `<img src="pulldash-media://${"c".repeat(64)}.svg">`,
    `<img src="pulldash-media://${"d".repeat(64)}.png.extra">`,
  ].join("\n");

  expect(extractMediaRefs(html)).toEqual([imgId, vidId]);
});

test("previewMediaItems covers only referenced media that has settled, with a label for cleaned-up images", () => {
  const [img, goneImg, goneVid, loading, unreferenced] = [
    `${"1".repeat(64)}.png`,
    `${"2".repeat(64)}.webp`,
    `${"3".repeat(64)}.mp4`,
    `${"4".repeat(64)}.png`,
    `${"5".repeat(64)}.png`,
  ];
  const ref = (id: string) => `pulldash-media://${id}`;
  const blob = new Blob(["png"]);

  expect(rewriteMediaRefs(`<img src="${ref(img)}">`)).toBe(
    `<img src="${rewriteMediaRefs(ref(img))}">`
  );
  expect(rewriteMediaRefs(ref(img))).not.toContain("pulldash-media://");

  const path = "/api/media/pr/acme/app/1/";
  const items = previewMediaItems(
    [img, goneImg, goneVid, loading],
    path,
    {
      resolved: new Map([
        [path + img, blob],
        [path + unreferenced, new Blob()],
      ]),
      failed: new Set([path + goneImg, path + goneVid]),
    },
    "Media cleaned up after merge"
  );
  expect(items.map((i) => i.placeholder)).toEqual(
    [img, goneImg, goneVid].map((id) => rewriteMediaRefs(ref(id)))
  );
  expect(items[0].media).toBe(blob);
  expect(items[1].media).toStartWith("data:image/svg+xml;charset=utf-8,");
  expect(items[1].media).toContain("Media%20cleaned%20up%20after%20merge");
  expect(items[2].media).toBe("");
});

test("settled media is swapped into the live document, touching only elements still waiting for it", () => {
  const pending = (c: string, ext = "png") =>
    rewriteMediaRefs(`pulldash-media://${c.repeat(64)}.${ext}`);

  // Record writes: setting `src` again, even to the same value, reloads media
  const writes: string[] = [];
  const element = (tagName: string, initial: string) => {
    let value = initial;
    const attribute = {
      name: "src",
      get value() {
        return value;
      },
      set value(next: string) {
        writes.push(next);
        value = next;
      },
    };
    return { tagName, attributes: [attribute] };
  };
  const src = (el: FakeElement) => el.attributes[0].value;
  const first = element("IMG", pending("1"));
  const second = element("IMG", pending("2"));
  const cleanedUp = element("IMG", pending("3"));
  let loads = 0;
  const source = {
    ...element("SOURCE", pending("4", "webm")),
    parentNode: { readyState: 0, load: () => loads++ },
  };
  const style = {
    tagName: "STYLE",
    attributes: [],
    textContent: `.a{background:url(${pending("1")})}`,
  };
  const bridge = runBridge(300, [first, second, cleanedUp, source, style]);
  const { posted, channel } = bridge;
  const sendMedia = (media: unknown) => bridge.sendMessage({ media });

  // Only the parent is given the port that media comes in on
  const ready = posted.filter((p) => p.data.type === HTML_PREVIEW_READY_EVENT);
  expect(ready).toHaveLength(1);
  expect(ready[0].ports).toEqual([channel.port2]);
  const image = { placeholder: pending("1"), media: new Blob(["png"]) };

  // Malformed messages are ignored
  for (const bad of [
    null,
    "x",
    [null],
    [{ placeholder: 1, media: "x" }],
    [{ placeholder: "data:image", media: "x" }],
    [{ placeholder: pending("1"), media: { evil: true } }],
  ]) {
    sendMedia(bad);
  }
  expect(writes).toEqual([]);

  sendMedia([image]);
  expect(writes).toEqual(["blob:null/1"]);
  expect(style.textContent).toBe(".a{background:url(blob:null/1)}");

  // Later items leave the one already showing untouched
  sendMedia([
    { placeholder: pending("2"), media: new Blob(["png"]) },
    { placeholder: pending("3"), media: "data:gone" },
    { placeholder: pending("4", "webm"), media: new Blob(["webm"]) },
  ]);
  expect(writes).toHaveLength(4);
  expect(src(second)).toBe("blob:null/2");
  expect(src(cleanedUp)).toBe("data:gone");
  expect(src(source)).toBe("blob:null/3");
  expect(loads).toBe(1);

  // A page script that shows another image later gets the loaded media
  const swapped = element("IMG", pending("2"));
  bridge.mutate([{ type: "attributes", target: swapped }]);
  expect(src(swapped)).toBe("blob:null/2");
  expect(bridge.revoked).toEqual([]);

  // Replacing an item swaps its URL in place, then frees the old one
  sendMedia([image]);
  expect(src(first)).toBe("blob:null/4");
  expect(src(second)).toBe("blob:null/2");
  expect(bridge.revoked).toEqual(["blob:null/1"]);
});
