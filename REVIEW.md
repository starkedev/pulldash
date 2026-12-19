# Review instructions

How to review pull requests in this repository. Project context (tooling,
testing conventions, PR workflow) lives in `AGENTS.md`; this file only changes
what a review flags, at what severity, and what it skips.

Pulldash is a public repository. It handles users' GitHub tokens in the
browser, and its whole reason to exist is being faster than GitHub's own PR
review.

## What Important means here

Report as **Important** only a concrete, reachable problem in one of these
areas. Name the input or state that triggers it.

1. **Secrets and private data.** A token, key, credential, private hostname,
   internal URL or personal email in source, config, tests, docs or logs. Any
   path that sends a GitHub token somewhere other than GitHub's API, or puts it
   in a URL, log or error message.
2. **Auth and isolation.** Rendered PR content (markdown, HTML previews,
   images) that can reach Pulldash's origin, storage or tokens. For example:
   an iframe with both `allow-scripts` and `allow-same-origin`, a weakened
   CSP, unsanitized HTML outside a sandbox, or `postMessage` handlers that
   don't check `event.source`.
3. **Scoping.** Org/repo scoping that fails open: an error, timeout or
   malformed response that shows data the deployment is configured to hide.
4. **Saved data.** A change to anything persisted (localStorage keys, IndexedDB,
   cached API shapes) that breaks data already saved by an older version, or a
   server/client contract change where the reader does not accept both the old
   and new shape.
5. **Performance regressions.** Work that scales with diff or file size on the
   main thread, re-renders of large lists on unrelated state changes, or
   blocking network waterfalls on the review path. Performance is this
   project's first priority: treat a noticeable slowdown as a bug.
6. **Correctness.** Logic that is wrong for a realistic input: wrong file,
   line or comment shown; review actions sent to the wrong PR; lost drafts.

Everything else is **Nit** at most.

## Always check

- **Tests at the data layer.** A behaviour change in a file that has tests
  needs a focused test case there. Flag timing-based tests (`setTimeout`,
  `setImmediate`, sleeps, wall-clock races), tests that reach into private
  internals instead of the public seam, and `it` instead of `test`. Do not ask
  for duplicate micro-tests.
- **Module depth.** Flag pass-through wrappers, helpers with no caller, logic
  that belongs in the data layer living in a component, and imports that point
  from a lower layer up into a higher one.
- **Scope drift.** Compare the diff with the PR description. Flag unrelated
  refactors and silent workarounds, and error paths that swallow a failure
  instead of showing the user an actionable state.

## Cap the nits

Report at most **3** Nits per review, and only the most useful ones. If there
are none worth a reader's time, report none.

## Do not report

- Formatting, import order, naming taste, or anything `bun fmt`,
  `bun typecheck` or the linter already enforces.
- Generated or vendored files: `dist/`, `bun.lock`, `*.generated.*`.
- Speculative issues with no concrete trigger ("this could be slow if…" with
  no realistic size), or suggestions to add comments or docs.
- Problems that exist unchanged on the base branch, unless this PR makes them
  worse.

## Evidence

Every finding names the file and line, the triggering input or state, and the
smallest fix. If you can't name a trigger, don't post the finding.
