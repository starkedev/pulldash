# Self-Hosting Pulldash

Pulldash is client-side first: the browser calls GitHub's API directly using your browser-stored OAuth or PAT token, while the lightweight Node/Bun server (`src/node/main.ts`) serves the built bundle (`dist/browser`) and proxies GitHub's Device Authorization endpoints (`/api/auth/device/*`).

Keep all private configuration under `~/.config/pulldash/` so nothing sensitive is committed to the repository.

## 1. Build the browser bundle

```sh
bun install --frozen-lockfile
bun run build:browser
```

Re-run `bun run build:browser` after pulling updates before restarting the service.

## 2. Local / Tailnet preview with `portless`

```sh
PULLDASH_HOST=127.0.0.1 PULLDASH_PORT=3002 bun run dev:node
portless alias pulldash 3002
```

Verify health and runtime config:

```sh
curl -fsS http://127.0.0.1:3002/api/health
curl -fsS http://127.0.0.1:3002/api/config
```

To restrict PR lists and repository search to one or more GitHub organizations (and unlock an org-wide **All PRs** filter), set `PULLDASH_ORGS=my-org` (comma-separated for multiple) in `~/.config/pulldash/env`. Pulldash refuses to start if any entry isn't a GitHub org name, rather than running unscoped.

## 3. User `systemd` + `cloudflared` (Cloudflare Access)

1. Copy the templates into private local config paths:
   - `deploy/env.example` -> `~/.config/pulldash/env`
   - `deploy/tunnel.yml.example` -> `~/.config/pulldash/tunnel.yml` (set your hostname)
   - `deploy/pulldash.service.example` -> `~/.config/systemd/user/pulldash.service` (set `WorkingDirectory`)
   - `deploy/pulldash-tunnel.service.example` -> `~/.config/systemd/user/pulldash-tunnel.service` (set tunnel name & credentials file)
2. Protect the public hostname in Cloudflare Zero Trust / Cloudflare Access before starting the tunnel.
3. Enable and start the units:

```sh
systemctl --user daemon-reload
systemctl --user enable --now pulldash.service
systemctl --user enable --now pulldash-tunnel.service
```

## 4. Opt-in Rich HTML Previews in PR Descriptions

PR descriptions support opt-in fenced `html-preview` and `pr-html` blocks rendered inside a strictly sandboxed `<iframe srcDoc>` (`sandbox="allow-scripts"`, no `allow-same-origin`, strict CSP, automatic height sizing, and dark/light theme support).

To keep `github.com` tidy, wrap the fenced block in `<details>`:

````markdown
<details>
<summary>Visual Walkthrough</summary>

```html-preview
<style>
  .card {
    padding: 12px 16px;
    border: 1px solid var(--pd-border);
    border-radius: 8px;
    background: var(--pd-surface);
  }
</style>
<div class="card">
  <strong>Before → After</strong>
  <p>Rendered live in Pulldash; collapsed cleanly on github.com.</p>
</div>
```

</details>
````

Theme CSS variables available inside preview blocks: `--pd-bg`, `--pd-surface`, `--pd-fg`, `--pd-muted`, `--pd-border`, `--pd-accent` (also aliased as `--bg`, `--surface`, `--fg`, `--muted`, `--border`, `--accent`), plus `html[data-theme="dark"|"light"]`.

## 5. Self-Hosted Screenshots & Videos for PR HTML Previews

Instead of base64-inlining large screenshots or videos into GitHub PR bodies, self-hosted instances can enable Pulldash's local media store (`PULLDASH_MEDIA_DIR` + `PULLDASH_MEDIA_TOKEN` in `~/.config/pulldash/env`):

- **Allowed formats (verified by magic bytes):** PNG, JPEG, WebP, GIF, MP4, WebM (default max 25 MiB per asset via `PULLDASH_MEDIA_MAX_BYTES`).
- **Served per PR:** `GET /api/media/pr/<owner>/<repo>/<number>/<id>` answers only when that PR's own upload record lists the file and the owner is in `PULLDASH_ORGS` (if set). Anything else is a 404, so copying an ID into another PR shows nothing: upload the file for each PR that uses it. Pulldash does not check GitHub permissions here: anyone who can reach the server and knows the PR and ID can fetch the file.
- **Private by default:** The browser fetches the viewed PR's media from the parent Pulldash origin (carrying your Cloudflare Access or reverse-proxy session) and hands the file to the strictly sandboxed preview iframe (`sandbox="allow-scripts"`, no `allow-same-origin`), which shows it through its own `blob:` URL.
- **Readable by the PR's own preview:** Scripts in a PR's preview can read the media uploaded for that same PR, and can send it elsewhere. Only upload what everyone who can edit that PR's description may see.
- **Cleanup on PR merge:** Set `PULLDASH_WEBHOOK_SECRET` and point a GitHub `pull_request` webhook (content type `application/json`, same secret) at `POST /api/media/webhook`. GitHub's signed merge notice then deletes the PR's media, wherever the PR was merged. If Pulldash sits behind an auth proxy, let that one path through: the signature authenticates it.
- **Expiry:** Without a webhook, media stays until `PULLDASH_MEDIA_TTL_DAYS` (default `30`) after the PR's last upload. Expired media, and files of that age left by an interrupted upload, are swept on the next upload.
- **Fail-safe:** Media still used by another PR is kept. If a PR's record under `prs/` can't be read, cleanup deletes nothing and logs the file to repair or remove. If `prs/` itself is missing while `blobs/` has media, uploads fail until you restore it, or create it empty to let the unrecorded media expire.

### Uploading and embedding media

```sh
curl -fsS -X POST http://127.0.0.1:3002/api/media \
  -H "Authorization: Bearer $PULLDASH_MEDIA_TOKEN" \
  -F "repo=your-org/your-repo" \
  -F "pr=123" \
  -F "file=@walkthrough.webm"
```

The response returns a content-addressed `ref` (`pulldash-media://<sha256>.<ext>`) to embed inside an `html-preview` block:

````markdown
```html-preview title="UI Walkthrough"
<img src="pulldash-media://<sha256>.webp" alt="Before and after" />
<video controls muted playsinline src="pulldash-media://<sha256>.webm"></video>
```
````

To delete a PR's media from CI or scripts (requires the media token):

```sh
curl -fsS -X DELETE http://127.0.0.1:3002/api/media/pr/your-org/your-repo/123 \
  -H "Authorization: Bearer $PULLDASH_MEDIA_TOKEN"
```
