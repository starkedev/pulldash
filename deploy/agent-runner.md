# Running agent fixes

Only enable this worker for trusted repositories whose contents can be sent to OpenAI, Anthropic and Google. Each submitted batch authorizes one fix on the PR branch. CI on that branch can execute changed code. Keep deployment credentials and privileged workflows off these branches.

Use the running T3 server and the same signed-in subscription accounts as Board. Make `t3` available on the service PATH. Check that the `codex`, `claudeAgent` and `antigravity` instances use your subscriptions and have paid overages disabled. Pulldash checks the actual instance, model and completed run against T3 after each turn. T3 controls the billing account. Pulldash has no direct model API.

Enable Workflows in T3 Labs. Install the workflow under the same Unix account as the worker and T3 server. For the default T3 home, run `install -Dm600 deploy/pulldash.ts ~/.t3/workflows/pulldash.ts`. Update this copy with each worker release. Each agent turn appears in Workflows under Pulldash. File reads continue the same fix transcript. The review gets a separate transcript. Existing sidebar threads stay unchanged.

The worker reads `userdata/statev2.sqlite` under `T3CODE_HOME` (default `~/.t3`) read-only because the workflow CLI omits the agent turn ID. Check compatibility with the workflow journal after T3 upgrades. Missing or inconsistent results pause the job.

Only a failed T3 run with a matching provider, model, run ID and confirmed usage limit triggers a switch to agy (Antigravity, `gemini-4-neon`). For a fix, agy receives the selected threads, paths and any files already read. For a review, it receives the same concerns and incremental diff as Claude. The recorded provider and commit author identify who completed the work. If agy is capped too, the group pauses. A manual retry starts with the original provider for that stage.

Create a dedicated empty T3 project for structured responses. Restrict tool and file access in the T3 environment before enabling this worker. The CLI inherits T3 permissions and cannot enforce isolation by itself. Keep the project separate from checkouts, service credentials and deployment configuration. T3 retains workflow inputs and thread contents, including submitted review text and code. Use this feature only with trusted authors and branches.

Set these values privately in the service environment.

| Setting                       | Purpose                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `PULLDASH_AGENT_GITHUB_TOKEN` | Token scoped to the configured repositories with contents and pull request read/write permissions                                             |
| `PULLDASH_AGENT_T3_PROJECT`   | Dedicated T3 project ID or absolute project path                                                                                              |
| `PULLDASH_AGENT_CODEX_MODEL`  | Optional Codex model override. Defaults to Board’s `gpt-6.3-astra`                                                                            |
| `PULLDASH_AGENT_CLAUDE_MODEL` | Optional Claude model override. Defaults to Board’s `claude-opus-5-5`                                                                         |
| `PULLDASH_AGENT_TEST_IMAGE`   | Single-repository mode only. Full lowercase 64-character local Podman image ID, with the toolchain and offline dependencies already installed |
| `PULLDASH_AGENT_TEST_COMMAND` | Single-repository mode only. Trusted command for the repository, run with `/bin/sh -ec` in a writable copy at `/work`                         |

For multiple repositories, set [`PULLDASH_AGENT_REPOS_FILE`](README.md#5-optional-agent-review-groups). Each entry supplies the pinned image and command for that repository. The worker ignores the single-repository test settings in this mode.

Run the service under an unprivileged Linux account with Git and rootless Podman in `/usr/bin`, working cgroup limits and a private temporary directory. Use an image with a shell, `cp`, and no credentials or inherited volumes. Tests have no network, a 2 GiB workspace, 4 GiB memory, two CPUs and nine minutes. A test failure stops the push. Verify isolation with `PULLDASH_CANARY_IMAGE` set to the full local Ubuntu image ID when running `bun test src/node/agent/runner.test.ts`.

Codex gets the selected threads, eligible file paths and requested UTF-8 source blobs. One batch uses up to six proposal turns, with one extra attempt if a confirmed limit requires a new agy thread. The controller applies unique text replacements and new files to a private Git index. Hidden paths, deletions of entire files, binary patches and changes requiring external tools are unsupported. The controller passes review data through a temporary owner-only file in `~/.local/state/pulldash/requests` and keeps Git credentials out of the T3 command environment. It pushes a child of the verified head with an explicit lease.

A fresh Claude thread receives the original concerns, selected requests and incremental diff. Inputs exceeding 512 KiB, including the combined review input, stop the run. Provider context limits can be lower. When T3 needs input, times out, reports an unrecognized error or returns an unexpected run, the group pauses. The T3 thread can remain active after a CLI timeout. Inspect T3 and the remote head before resuming. Each retry starts a fresh thread for that stage.

## App recordings

In Send to T3, ask for an interaction such as “Record opening /settings, selecting Notifications and turning on reminders.” Install the updated workflow with the worker. The fix proposal supplies steps, even for a recording without edits. Recording runs separately on the proposed checkout after any required checks. A recording failure appears in the footer and does not block an otherwise valid fix.

Enable this per repository with an optional `record` command next to `image` and `command` in the repository map. The pinned image needs the app's offline dependencies, a startup script, Node, Playwright, its matching Chromium and FFmpeg binaries, and [record.mjs](record.mjs) installed beside Playwright under `/opt/recorder`. Use synthetic seed data. No host credentials, network or live services are available.

For example, with an image-provided launcher that starts the app and returns once it is ready at `http://127.0.0.1:4173`, add this field.

```json
{
  "record": "/opt/start-demo </dev/null >&2 && exec node /opt/recorder/record.mjs"
}
```

The command receives up to 40 steps as JSON on stdin, starting with `["open","/path"]`. `RECORD_ORIGIN` lists the local sites steps may open, separated by spaces, and paths open on the first. `RECORD_STORAGE_STATE` optionally holds Playwright storage state as JSON, such as a demo user's session. Subsequent steps may open another path, click a CSS selector, fill a selector with text, or wait for a selector to become visible. Keep logs on stderr. Only base64 WebM goes to stdout, limited to 8 MiB decoded. A custom recorder can implement the same contract. Never evaluate steps as shell commands.

The footer loads the video on demand through the authenticated agent route. SQLite retains the latest successful recording per PR, outside polling responses and GitHub replies. A new successful recording replaces the previous one.

### Stayble sample

Run `sh deploy/build-stayble-recorder.sh <checkout> <image-id>` on the worker host with a trusted, clean Stayble checkout prepared by its worktree setup and the ID of its existing Ubuntu test image. The build uses the local Node executable, Bun dependencies, generated API client and debug server. Install the matching Playwright Chromium headless shell and FFmpeg in the host Playwright cache first. The build downloads system libraries. Recording itself runs offline.

Use the resulting full image ID for Stayble in the private repository map. Leave the check command unchanged and set `record` to `sh /opt/recorder/stayble-record.sh`. The launcher serves the proposed web source. The server, generated client and seed commands come from the image. Rebuild it for API, backend, seed or dependency changes.

Each recording starts from the demo businesses that Stayble's staging resets to each morning, seeded afresh so dates are current. The build takes the commands from the checkout's `dev/seed.ts`. A recording contains no production data and nothing people entered on staging, and its changes are discarded afterwards. The seed includes the names and email addresses of the team members listed in that file, so team pages and some records show them.

Paths open Kōwhai Kennels & Cattery, signed in as its sample owner. The login site, `http://login.localhost:4173/`, opens signed out.

For example, ask Send to T3 to record opening `/customers`, waiting for Hemi Walker and opening that customer. For the sign-in page, ask it to open `http://login.localhost:4173/`, wait for `#email`, fill it with `invalid`, click `button[type=submit]` and wait for `#email-error`. The initial wait keeps startup out of the clip. The checked-in recorder uses the Playwright screencast API tested with Stayble’s Playwright 1.64.1.

For a local check, set `PULLDASH_STAYBLE_CHECKOUT` to the prepared checkout and `PULLDASH_STAYBLE_IMAGE` to the resulting image ID. Run `bun test src/node/agent/runner.test.ts`. Set `PULLDASH_STAYBLE_VIDEOS` to a directory to keep the videos. The test exports the Git index to a temporary directory, so local databases and credentials stay outside the container.
