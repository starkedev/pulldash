# Running agent fixes

Only enable this worker for trusted repositories whose contents can be sent to OpenAI and Anthropic. Each submitted batch authorizes one fix on the PR branch. CI on that branch can execute changed code. Keep deployment credentials and privileged workflows off these branches.

Use the running T3 server and the same signed-in subscription accounts as Board. Make `t3` available on the service PATH. Check that the `codex` and `claudeAgent` instances use your subscriptions and have paid overages disabled. Pulldash checks the actual instance, model and completed run against T3 after each turn. T3 controls the billing account. Pulldash has no direct model API or fallback.

Create a dedicated empty T3 project for structured responses. Restrict tool and file access in the T3 environment before enabling this worker. The CLI inherits T3 permissions and cannot enforce isolation by itself. Keep the project separate from checkouts, service credentials and deployment configuration. T3 retains thread contents, including submitted review text and code. Use this feature only with trusted authors and branches.

Set these values privately in the service environment.

| Setting                       | Purpose                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PULLDASH_AGENT_GITHUB_TOKEN` | Repository-scoped token with contents and pull request read/write permissions                                    |
| `PULLDASH_AGENT_T3_PROJECT`   | Dedicated T3 project ID or absolute project path                                                                 |
| `PULLDASH_AGENT_CODEX_MODEL`  | Optional Codex model override. Defaults to Board’s `gpt-6.3-astra`                                               |
| `PULLDASH_AGENT_CLAUDE_MODEL` | Optional Claude model override. Defaults to Board’s `claude-opus-5-5`                                            |
| `PULLDASH_AGENT_TEST_IMAGE`   | Full lowercase 64-character local Podman image ID, with the toolchain and offline dependencies already installed |
| `PULLDASH_AGENT_TEST_COMMAND` | Trusted command for the repository, run with `/bin/sh -ec` in a writable copy at `/work`                         |

Run the service under an unprivileged Linux account with Git and rootless Podman in `/usr/bin`, working cgroup limits and a private temporary directory. Use an image with a shell, `cp`, and no credentials or inherited volumes. Tests have no network, a 2 GiB workspace, 4 GiB memory, two CPUs and nine minutes. A test failure stops the push. Verify isolation with `PULLDASH_CANARY_IMAGE` set to the full local Ubuntu image ID when running `bun test src/node/agent/runner.test.ts`.

Codex gets the selected threads, eligible file paths and requested UTF-8 source blobs. One batch uses one Codex thread with up to six turns. The controller applies unique text replacements and new files to a private Git index. Hidden paths, deletions of entire files, binary patches and changes requiring external tools are unsupported. The controller passes review data over standard input and keeps Git credentials out of the T3 command environment. It pushes a child of the verified head with an explicit lease.

A fresh Claude thread receives the original concerns, selected requests and incremental diff. Inputs exceeding 512 KiB, including the combined review input, stop the run. Provider context limits can be lower. When T3 needs input, times out, reports a quota limit or returns an unexpected run, the group pauses. The T3 thread can remain active after a CLI timeout. Inspect T3 and the remote head before resuming. Each retry starts a fresh thread for that stage.
