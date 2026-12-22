# Self-Hosting Pulldash

For agent access, see the [Pull CLI setup and permissions](cli.md).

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
| `PULLDASH_AGENT_AUTHOR`        | Exact GitHub login of the PR author, queued reply author and token owner                                                                          |
| `PULLDASH_AGENT_BRANCH_PREFIX` | Single-repository mode only. Trusted feature branch namespace ending in a slash, e.g. `task/`                                                     |
| `PULLDASH_AGENT_ORIGIN`        | Exact HTTPS origin without trailing slash, e.g. `https://pull.example.org`                                                                        |
| `PULLDASH_AGENT_KEY`           | Independent random operator secret of at least 32 characters. Enter it in Pulldash to unlock the worker.                                          |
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

Keep the public site behind access control. Preserve the browser's Origin and Referer headers. Restart the Bun service after configuration. Only the configured origin can unlock the worker. Archived repositories, cross-repository PRs and default or base branches are excluded.

Queue up to 30 replies in one PR. If returned replies take the queue past 30, a group sends the first 30 and the rest stay queued. Queuing publishes the replies to GitHub. Submit the group once you have checked the starting commit. The worker records the reviewed commit after publishing the review. Further groups use that commit. Rewritten history, incomplete commit lists and oversized inputs stop the run.

When T3 confirms a Codex or Claude usage limit, agy automatically takes over that step. Each review uses a fresh thread, even when agy also made the fix. Other provider failures or an unavailable fallback pause the group. Check sign-in and usage limits in T3. Resume the latest group in Pulldash. Before a fix, the worker checks the branch and retries the fix. After a push, it resumes the review on the saved patch. It never switches to a paid API. A newer group supersedes an older pause and returns its replies to the queue unless its fix landed.

If a publication or review fails after a push, check the remote branch and thread. Resume the latest failed group to verify the pushed commit and reconcile any outstanding comment. The worker compares the branch with the recorded fix first. If the push landed, it finishes the group. If the branch still has the original commit, it prepares the fix again. If the branch moved, it stops. It returns the replies to the queue only if nothing was posted, the push is not known to have succeeded and the PR's full commit list does not include the fix. Otherwise the replies stay with the group and are never sent again. A group that fails before any push also returns its replies. The worker will not repeat an uncertain comment. If it cannot confirm the outcome, inspect the PR before starting a fresh group. A restart follows the same rules for interrupted jobs. Keep the database across restarts.
