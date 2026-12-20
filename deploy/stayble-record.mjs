// Loaded inside the offline worker. Serve the proposed checkout, never a live site.
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "/work/web/node_modules/vite/dist/node/index.js";

const server = await createServer({
  root: "/work/web",
  logLevel: "error",
  server: { host: "127.0.0.1", port: 4173, strictPort: true },
});
try {
  await server.listen();
  // Require an answer from the local API before capturing a signed-out page.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("http://127.0.0.1:3000/api/health", {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.ok) break;
    if (attempt === 19) throw Error("Stayble API unavailable");
    await delay(250);
  }
  await import("./record.mjs");
} finally {
  await server.close();
}
