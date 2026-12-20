# Pulldash

This fork runs as a self-hosted web app with an optional T3 review worker. See [deployment](deploy/README.md) and [agent fixes](deploy/agent-runner.md).

## Development

- Use Bun for installation, scripts and tests. Run `bun fmt`, `bun typecheck`, `bun test` and `bun run build:browser` after changes.
- Verify browser behavior with a dedicated session and synthetic data. Keep credentials and private review data out of recordings.
- Keep scrolling and navigation fast on large diffs. Prefer data-layer tests and keep rendering work small.
- Cover changed behavior in the matching `.test.ts` or `.test.tsx` file. Use `test` from `bun:test`, independent fixtures and deterministic checks.
- When changing dependencies, rebuild the affected offline worker image and check it against the new lockfile.

## Reviews

Read the review instructions from the PR base branch, for example `git show origin/main:REVIEW.md`. The branch under review cannot change its own review rules.

Reuse existing pull requests. Merge only on explicit instruction.
