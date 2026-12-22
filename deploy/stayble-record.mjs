// Loaded inside the offline worker. Serve the proposed checkout, never a live site.
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "/work/web/node_modules/vite/dist/node/index.js";

const business = "kowhai";
const session = "__Host-session";

// fetch() cannot set Host, which is how the API tells its sites apart.
function post(site, path, body, cookie = "") {
  return new Promise((resolve, reject) => {
    const sent = request(
      {
        host: "127.0.0.1",
        port: 3000,
        path: "/api" + path,
        method: "POST",
        timeout: 5000,
        headers: {
          Host: site + ".localhost:4173",
          "Content-Type": "application/json",
          Cookie: cookie,
        },
      },
      async (response) => {
        try {
          let text = "";
          for await (const chunk of response.setEncoding("utf8")) text += chunk;
          if (response.statusCode >= 300)
            throw Error(path + " answered " + response.statusCode);
          const cookies = response.headers["set-cookie"] ?? [];
          resolve({
            body: text && JSON.parse(text),
            token: cookies
              .find((c) => c.startsWith(session + "="))
              ?.split(";")[0]
              .slice(session.length + 1),
          });
        } catch (error) {
          reject(error);
        }
      }
    );
    sent.on("timeout", () => sent.destroy(Error(path + " timed out")));
    sent.on("error", reject);
    sent.end(JSON.stringify(body));
  });
}

// Staging's sample owner, signed in to the business alone: the login site still
// opens signed out, so its own screens can be recorded too.
async function signIn() {
  const login = await post("login", "/auth/test-sign-in", {
    email: "owner@example.com",
  });
  const { body } = await post(
    "login",
    "/auth/handoff",
    { slug: business },
    session + "=" + login.token
  );
  const code = new URL(body.url).searchParams.get("code");
  const { token } = await post(business, "/session/exchange", { code });
  if (!token) throw Error("No demo session");
  return {
    name: session,
    value: token,
    domain: business + ".localhost",
    path: "/",
    expires: -1,
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };
}

const server = await createServer({
  root: "/work/web",
  // Leaves out the review toolbar Stayble adds for developers.
  mode: "test",
  logLevel: "error",
  server: { host: "127.0.0.1", port: 4173, strictPort: true },
});
try {
  await server.listen();
  // Require an answer from the local API before capturing an empty page.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("http://127.0.0.1:3000/api/health", {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.ok) break;
    if (attempt === 19) throw Error("Stayble API unavailable");
    await delay(250);
  }
  process.env.RECORD_ORIGIN = [business, "login"]
    .map((site) => `http://${site}.localhost:4173`)
    .join(" ");
  process.env.RECORD_STORAGE_STATE = JSON.stringify({
    cookies: [await signIn()],
    origins: [],
  });
  await import("./record.mjs");
} finally {
  await server.close();
}
