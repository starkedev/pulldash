<h1>
  <img src="src/browser/logo.svg" alt="pulldash logo" width="40" height="40" align="center">
  Pulldash
</h1>

Self-hosted GitHub pull request review, forked from [Coder’s Pulldash](https://github.com/coder/pulldash).

[Deploy the web app](deploy/README.md) or [configure T3 fixes and recordings](deploy/agent-runner.md). Single-organization deployments support short review links such as `/project/123` alongside `/owner/project/pull/123`.

![Example](./docs/screenshots/overview.png)

## Features

- **Custom filters**: Add repos and filter by review requests, authored PRs, or all activity.

  ![Filtering PRs](./docs/screenshots/filtering.png)

- **Keyboard-driven**: `j`/`k` to navigate files, arrows for lines, `c` to comment, `s` to submit.

  ![Keybinds](./docs/screenshots/keybind-driven.png)

- **Fast file search**: `Ctrl+K` to fuzzy-find across hundreds of changed files.

  ![Search](./docs/screenshots/search.png)

## Why

- GitHub's review UI is slow (especially for large diffs)
- No central view to filter PRs you care about
- AI tooling has produced more PRs than ever before—making a snappy review UI essential

## How It Works

The browser queries GitHub directly. The Bun server serves the app, handles device authorization and optionally runs T3 fixes in isolated checkouts.

- **Web Worker pool**: Diff parsing and syntax highlighting run in workers sized to `navigator.hardwareConcurrency`. The main thread stays free for scrolling.

- **Pre-computed navigation**: When a diff loads, we index all navigable lines. Arrow keys are O(1)—no DOM queries.

- **External store**: State lives outside React ([`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore)). Focusing line 5000 doesn't re-render the file tree.

- **Virtualized rendering**: Diffs, file lists, and the command palette only render visible rows.

## Development

```bash
bun install
bun dev
```

## License

[AGPL](./LICENSE)
