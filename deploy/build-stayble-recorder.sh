#!/bin/sh
# Build from a trusted Stayble checkout after its normal worktree setup.
set -eu
src=${1:?Stayble checkout required}
base=${2:?Pinned local Stayble test image ID required}
here=$(dirname "$(realpath "$0")")
cache=${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage"/stayble/web "$stage"/stayble/api "$stage"/recorder "$stage"/browsers
cp "$src/target/debug/stayble" "$stage/stayble/server"
# The commands staging's morning reset replays, so recordings show the same demo businesses.
(cd "$src" && bun -e 'const { seedCommands } = await import("./dev/seed.ts"); process.stdout.write(await seedCommands());') >"$stage/stayble/seed-commands.tsv"
test -s "$stage/stayble/seed-commands.tsv"
cp "$(node -p process.execPath)" "$stage/node"
cp -a "$src/node_modules" "$src/bun.lock" "$stage/stayble/"
cp -a "$src/web/node_modules" "$stage/stayble/web/"
for file in index limits rules types; do
  cp "$src/web/src/lib/api/$file.ts" "$stage/stayble/api/"
done
cp "$here/record.mjs" "$here/stayble-record.mjs" "$here/stayble-record.sh" "$stage/recorder/"
ln -s ../stayble/node_modules/.bun/node_modules "$stage/recorder/node_modules"
for tool in chromium-headless-shell ffmpeg; do
  revision=$(bun -e 'console.log(require(process.argv[1]).browsers.find(b=>b.name===process.argv[2]).revision)' "$stage/recorder/node_modules/playwright-core/browsers.json" "$tool")
  cp -a "$cache/$(echo "$tool" | tr - _)-$revision" "$stage/browsers/"
done
podman build --pull=never --layers --build-arg "BASE=$base" -f "$here/stayble-record.Containerfile" "$stage"
