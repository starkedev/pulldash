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

## 5. Optional agent review groups

The Bun server leaves agent work disabled unless you set `PULLDASH_AGENT_REPOS_FILE` or the single-repository `PULLDASH_AGENT_REPO`. Configure [the T3 runner and its isolated test image](agent-runner.md) first. Pulldash uses the Codex, Claude and agy (Antigravity) subscriptions already signed in through T3. No model API keys are required. Only enable this on a trusted repository where you have permission to send source code and review comments to OpenAI, Anthropic and Google. Submitting a group authorizes a tested push to the PR branch and GitHub replies in each selected thread.

Set these values in the private service environment. Use one worker process and a private database for the configured operator. The database separates jobs, reply IDs and review history by repository.

| Setting                        | Value                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PULLDASH_AGENT_REPOS_FILE`    | Absolute path to a private JSON file of trusted repository checks. Use this setting alone to select repositories.                                 |
| `PULLDASH_AGENT_REPO`          | Single-repository mode only. Exact GitHub name, e.g. `owner/project`                                                                              |
| `PULLDASH_AGENT_AUTHOR`        | Exact GitHub login of the PR author, comment author and token owner                                                                               |
| `PULLDASH_AGENT_BRANCH_PREFIX` | Single-repository mode only. Trusted feature branch namespace ending in a slash, e.g. `task/`                                                     |
| `PULLDASH_AGENT_ORIGIN`        | Exact HTTPS origin without trailing slash, e.g. `https://pull.example.org`                                                                        |
| `PULLDASH_AGENT_ISSUER`        | Cloudflare Access team URL, e.g. `https://team.cloudflareaccess.com`                                                                              |
| `PULLDASH_AGENT_AUDIENCE`      | Application Audience (AUD) tag for this site                                                                                                      |
| `PULLDASH_AGENT_EMAILS`        | Comma-separated exact email addresses for the operator                                                                                            |
| `PULLDASH_AGENT_GITHUB_TOKEN`  | Fine-grained token limited to the configured repositories with Contents and Pull requests read/write permissions                                  |
| `PULLDASH_AGENT_DB`            | Absolute SQLite path in a private, persistent directory outside the web root. The database contains review text, patches and publication history. |

The repository file can contain any nonempty subset of `starkedev/stayble`, `starkedev/relay`, `starkedev/.loom`, `starkedev/pulldash` and `starkedev/sharedle`. Changes to Loom's registry cannot expand this list. Configure each entry with the full local image ID and its test command. For example, replace the sample ID here with the ID of an offline image that includes the matching dependencies.

```json
{
  "starkedev/pulldash": {
    "image": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "command": "cmp bun.lock /opt/pulldash/bun.lock && ln -s /opt/pulldash/node_modules node_modules && bun typecheck && bun test"
  }
}
```

Keep the file outside the checkout and web root, writable only by the operator. Invalid or missing entries, unknown repository names and simultaneous selection of both configuration modes stop startup. In file mode, all feature branch prefixes are eligible, subject to the same author and repository checks. A failed test command or missing test image stops the fix before push.

Protect the entire site with Cloudflare Access. Forward Cf-Access-Jwt-Assertion, Origin and Referer to the worker. The worker verifies the signed assertion against the configured issuer, audience and operator email. Remove the old operator key setting and restart the service. Archived repositories, cross-repository PRs and default or base branches are excluded.

At the bottom of an open PR, **Send to T3** submits all unsent published conversation comments, inline comments and review summaries from the configured author, plus optional instructions. You can also send instructions alone. Draft GitHub comments are excluded. Automated reviews must retain the **Claude · Review**, **Codex · Review** or **agy · Review** heading or the worker publication marker so they can be distinguished from comments posted by the same account. When instructions are included, both summaries stay in Pull to avoid quoting private text on GitHub. Comment-only runs can reply to inline threads. The first request starts at the current head. Later requests use the last reviewed commit, or the current head if a rebase removed that commit. Keep the database to preserve submission receipts.

Agents can review PRs and submit chosen replies through the [Pull CLI](cli.md). **Send to T3** leaves out comments posted through it.

When T3 confirms a Codex or Claude usage limit, agy automatically takes over that step. Each review uses a fresh thread, even when agy also made the fix. Other provider failures or an unavailable fallback pause the group. Check sign-in and usage limits in T3. Resume the latest group in Pulldash. Before a fix, the worker checks the branch and retries the fix. After a push, it resumes the review on the saved patch. It never switches to a paid API. A newer group supersedes an older pause and releases its comments if no fix reached GitHub, so they can be sent again.

If a publication or review fails after a push, check the remote branch and thread. Resume the latest failed group to verify the pushed commit and reconcile any outstanding comment. If the push was never confirmed, the worker asks GitHub for the fix commit. If GitHub does not have it and the branch is still at its original commit, the worker prepares the fix again. If the branch moved, it stops and releases the comments. If the fix landed, even if a rebase then dropped it, or GitHub gives no clear answer, the comments stay claimed. If the branch moves before an answer without edits is posted, the comments are released. It will not repeat an uncertain comment. If it cannot confirm the outcome, inspect the PR before starting a fresh group. A restart resumes interrupted jobs from recorded checkpoints. Keep the database across restarts.

## 6. Self-Hosted Screenshots & Videos for PR HTML Previews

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
