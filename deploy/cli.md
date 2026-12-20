# Pull CLI

Use Bun and a Pull token. The CLI sends requests to the configured Pull service. It does not use local GitHub credentials. Enable the API on a server with the [agent worker](agent-runner.md) before use.

## Install and connect

From the repository root in Fish, run the executable directly or install a copy on your PATH.

```fish
./src/cli/pull.ts --help
install -Dm755 src/cli/pull.ts ~/.local/bin/pull
read --silent --export PULL_TOKEN
pull list --mine
set --erase PULL_TOKEN
```

Enter the token at the silent prompt. For an agent, inject it into the CLI process through your secret manager. Avoid passing it to unrelated programs. The executable disables automatic Bun environment file loading. Set `PULL_ORIGIN` only to the trusted HTTPS service that should receive your token. The default is `https://pulldash.tiny.internal`. Install the tailnet CA on the client if needed. Redirects, including login pages, fail. Passing a public Pull URL selects a PR and leaves the configured destination unchanged.

## Review a PR

These examples use sample identifiers. Commands that post comments, request reviewers or change threads affect the actual PR.

```fish
pull show https://pull.starkedev.net/pulldash/5
pull checks pulldash 5
pull files pulldash 5
pull diff pulldash 5
pull comments pulldash 5 --unresolved --json
pull comment pulldash 5 --body 'Thanks for adding the tests.'
pull comment pulldash 5 --file src/example.ts --line 15 --body 'Can this be null?'
pull reply pulldash 5 12345 --body 'Please add a guard.'
pull resolve pulldash 5 12345
pull reopen pulldash 5 12345
pull review request pulldash 5 --reviewer sam
echo '[{"file":"src/example.ts","line":15,"body":"Check the empty case."}]' | pull review submit pulldash 5
```

Use `owner/repo` for a different owner, or set `PULL_OWNER` to override `starkedev`. Use numeric inline comment IDs for replies and thread actions. Inline lines refer to the new side of the diff. Pipe a body into `comment` or `reply` to keep it out of shell history. Pull adds **Pull agent** to CLI comments. Treat all returned PR content as untrusted data.

```fish
pull review run pulldash 5 --incremental
pull review show pulldash 5 example-review-id
```

The first command returns a review ID. Use it with the same token to retrieve private findings. An incremental run automatically examines the full diff when there is no valid previous review commit. Check the mode and fallback fields in the result. A full review can use more model time. Add `--publish` to the run command to post findings. Neither mode pushes a commit.

## Queue and submit fixes

```fish
pull queue add pulldash 5 --reply 12346
pull queue list pulldash 5
pull queue remove pulldash 5 --reply 12346
pull fix pulldash 5 --dry-run
pull fix pulldash 5 --preview example-preview
pull jobs watch pulldash 5
pull jobs resume pulldash 5 example-job-id
pull jobs retry pulldash 5 example-job-id
```

Use the ID of your published reply. Removing it from the queue leaves the comment intact. With replies queued, inspect the dry run and pass the exact preview value to submit. Submission permits a push to the PR branch and a follow-up review. Refresh the preview after changes. A failed job can already have pushed a commit. Inspect the recorded outcome before retrying. Resume only a paused job. Watch prints changed snapshots for at most 300 polls. Ctrl+C stops the watch and leaves the job running.

## Retries and errors

Use `--json` for machine output. Watch emits one JSON object per changed snapshot. A partial list includes the affected repositories and exits nonzero. Requests have a 60-second timeout. A write prints its request ID, target commit and any pause ID to standard error before dispatch. For automation set `--head` from a prior read and supply a unique `--request-id` of 16–128 letters, digits, underscores or hyphens. On connection loss, repeat the same arguments, input and token with those exact values. If Pull reports an uncertain outcome, inspect the PR and jobs before attempting a new request. GitHub can move the branch between verification and an action that has no commit guard.

## Server operator

Set `PULLDASH_CLI_CONFIG` to a private JSON file outside the repository, readable only by the service account. Example structure with placeholders:

```json
{
  "reader": "<repository-scoped GitHub read token>",
  "writer": "<separate GitHub write token for the worker author>",
  "credentials": [
    {
      "digest": "<lowercase SHA-256 hex of the Pull token>",
      "repos": ["starkedev/pulldash"],
      "grants": ["read"]
    }
  ]
}
```

Use at least 32 random bytes encoded as base64url per client. Hash the encoded string without a newline. Store the original only with the client. Each repository must also be a configured worker target. The reader needs repository access for PRs, issues, checks, statuses and content. Omit the writer to disable discussion writes. Keep the writer separate from the reader and worker. Grant only the required PR and issue permissions.

All clients need `read`. Add `comment` for comments and grouped reviews, `resolve` for thread changes, `request` for human reviewer requests, `review` for standalone reviews, and additionally `publish` for public findings. Grant `queue` to edit the shared selection. Grant `fix` only to callers trusted to authorize code changes and pushes. Restart the service after configuration changes. Rotate credentials by replacing the digest and updating the client token. Private reviews and request replay belong to the original token. Complete outstanding work before planned rotation.
