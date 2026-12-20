# Running agent fixes

Only enable this worker for trusted repositories whose contents can be sent to OpenAI and Anthropic. Each submitted batch authorizes one fix on the PR branch. CI on that branch can execute changed code. Keep deployment credentials and privileged workflows off these branches.

Set these values privately in the service environment. API billing is separate from interactive subscriptions.

| Setting                                            | Purpose                                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `PULLDASH_AGENT_GITHUB_TOKEN`                      | Repository-scoped token with contents and pull request read/write permissions                                    |
| `OPENAI_API_KEY`, `PULLDASH_AGENT_CODEX_MODEL`     | OpenAI Responses API key and a Codex model supporting strict JSON schema output                                  |
| `ANTHROPIC_API_KEY`, `PULLDASH_AGENT_CLAUDE_MODEL` | Anthropic Messages API key and Claude model                                                                      |
| `PULLDASH_AGENT_TEST_IMAGE`                        | Full lowercase 64-character local Podman image ID, with the toolchain and offline dependencies already installed |
| `PULLDASH_AGENT_TEST_COMMAND`                      | Trusted command for the repository, run with `/bin/sh -ec` in a writable copy at `/work`                         |

Run the service under an unprivileged Linux account with Git and rootless Podman in `/usr/bin`, working cgroup limits and a private temporary directory. Use an image with a shell, `cp`, and no credentials or inherited volumes. Tests have no network, a 2 GiB workspace, 4 GiB memory, two CPUs and nine minutes. A test failure stops the push. Verify isolation with `PULLDASH_CANARY_IMAGE` set to the full local Ubuntu image ID when running `bun test src/node/agent/runner.test.ts`.

Codex gets the selected threads, eligible file paths and requested UTF-8 source blobs. One batch can require up to six Responses requests. The controller applies unique text replacements and new files to a private Git index. Hidden paths, deletions of entire files, binary patches and changes requiring external tools are unsupported. The model has no shell. Only the trusted controller holds Git credentials. It pushes a child of the verified head with an explicit lease.

Claude receives the review context and incremental diff without tools. Inputs exceeding 512 KiB, including the combined review input, stop the run. Provider context limits can be lower. After an interruption, inspect the recorded stage and remote head before submitting further work.
