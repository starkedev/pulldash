// Install alongside Playwright in the pinned image, outside the checkout.
import { readFile, stat, mkdtemp } from "node:fs/promises";
import { chromium } from "playwright";

const origin = process.env.RECORD_ORIGIN ?? "http://127.0.0.1:4173";
let input = "";
for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;
const steps = JSON.parse(input);
if (steps[0]?.[0] !== "open") throw Error("Expected an initial app route");

const browser = await chromium.launch({ slowMo: 300 });
try {
  const viewport = { width: 1280, height: 720 };
  const context = await browser.newContext({ viewport });
  context.setDefaultTimeout(30000);
  const page = await context.newPage();
  const path =
    (await mkdtemp((process.env.TMPDIR || "/tmp") + "/record-")) + "/app.webm";
  // Exclude startup and the optional initial readiness check.
  const ready = steps[1]?.[0] === "waitFor" ? 1 : 0;
  for (const [index, [action, target, value]] of steps.entries()) {
    if (typeof target !== "string") throw Error("Missing target");
    switch (action) {
      case "open": {
        const url = new URL(target, origin);
        if (url.origin !== origin) throw Error("Expected a local app path");
        const response = await page.goto(url.href);
        if (!response?.ok()) throw Error("App route unavailable");
        break;
      }
      case "click":
        await page.locator(target).click();
        break;
      case "fill":
        await page.locator(target).fill(value);
        break;
      case "waitFor":
        await page.locator(target).waitFor({ state: "visible" });
        break;
      default:
        throw Error("Unsupported interaction");
    }
    if (index === ready) {
      await page.screencast.start({ path, size: viewport });
      await page.screencast.showActions({ style: { title: "display:none" } });
      await page.waitForTimeout(750);
    }
  }
  // Keep the final state visible during playback.
  await page.waitForTimeout(1200);
  await page.screencast.stop();
  await context.close();
  if ((await stat(path)).size > 8 * 1024 * 1024) throw Error("Video too large");
  process.stdout.write(await readFile(path, "base64"));
} finally {
  await browser.close();
}
