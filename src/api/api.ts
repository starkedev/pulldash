import { Hono } from "hono";
import { parseAllowedOrgs } from "./allowed-orgs";
import { createMediaRoutes } from "./media";
import { MediaStore, parseMediaConfig, type MediaConfig } from "./media-store";

// ============================================================================
// GitHub OAuth App Configuration
// ============================================================================

// OAuth App (not GitHub App) - enables simple user authentication
// like the GitHub CLI, without requiring app installation on repos.
// Users just authorize and get access to their repos based on scopes.
// Self-hosted instances can override via GITHUB_CLIENT_ID env var.
const DEFAULT_GITHUB_CLIENT_ID =
  process.env.GITHUB_CLIENT_ID || "Ov23ct2e5eDCkITh5xlh";
// Note: Client secret would be added here for OAuth web flow in the future
// const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;

export interface CreateApiOptions {
  githubClientId?: string;
  allowedOrgs?: string[];
  mediaConfig?: MediaConfig | null;
  now?: () => number;
}

// ============================================================================
// API Routes
// ============================================================================

export function createApi(options?: CreateApiOptions) {
  const githubClientId = options?.githubClientId ?? DEFAULT_GITHUB_CLIENT_ID;
  const allowedOrgs =
    options?.allowedOrgs ?? parseAllowedOrgs(process.env.PULLDASH_ORGS);
  const mediaConfig =
    options && "mediaConfig" in options
      ? (options.mediaConfig ?? null)
      : parseMediaConfig(process.env);
  const mediaStore = mediaConfig
    ? new MediaStore(mediaConfig, { now: options?.now })
    : null;

  const app = new Hono()
    .basePath("/api")

    // Health check for self-hosted deployments and reverse proxies
    .get("/health", (c) => c.json({ ok: true }))

    // Runtime configuration for self-hosted deployments (non-secret)
    .get("/config", (c) => c.json({ allowedOrgs }))

    // Device Authorization - Step 1: Request device code
    // Proxies to GitHub since their endpoint doesn't support CORS
    // For OAuth Apps, we request scopes here. 'repo' gives full access to
    // private repos - same as what the GitHub CLI uses.
    .post("/auth/device/code", async (c) => {
      try {
        const response = await fetch("https://github.com/login/device/code", {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            client_id: githubClientId,
            scope: "repo read:user",
          }),
        });

        if (!response.ok) {
          const error = await response.text();
          return c.json(
            {
              error: "Failed to initiate device authorization",
              details: error,
            },
            500
          );
        }

        const data = await response.json();
        return c.json(data);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 500);
      }
    })

    // Device Authorization - Step 2: Poll for access token
    // Proxies to GitHub since their endpoint doesn't support CORS
    .post("/auth/device/token", async (c) => {
      try {
        const body = await c.req.json();
        const { device_code } = body;

        if (!device_code) {
          return c.json({ error: "device_code is required" }, 400);
        }

        const response = await fetch(
          "https://github.com/login/oauth/access_token",
          {
            method: "POST",
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              client_id: githubClientId,
              device_code,
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }),
          }
        );

        if (!response.ok) {
          const error = await response.text();
          return c.json(
            { error: "Failed to get access token", details: error },
            500
          );
        }

        const data = await response.json();
        return c.json(data);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 500);
      }
    });

  if (mediaStore) {
    app.route("/media", createMediaRoutes(mediaStore, allowedOrgs));
  }
  // Anything else here is a 404, not the app page the server falls back to
  app.all("/media/*", (c) => c.json({ error: "Media not found" }, 404));

  return app;
}

// Optional org scope and media store for self-hosted instances.
// Invalid values throw here, stopping startup rather than running misconfigured.
const api = createApi();

export default api;
export type AppType = typeof api;
