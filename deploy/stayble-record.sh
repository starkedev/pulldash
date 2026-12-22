#!/bin/sh
set -eu
recorder=$(dirname "$(realpath "$0")")
stayble=$recorder/../stayble
cmp bun.lock "$stayble/bun.lock" >&2
cp -a "$stayble/node_modules" .
cp -a "$stayble/web/node_modules" web/
cp "$stayble"/api/*.ts web/src/lib/api/
export STAYBLE_DATA_DIR=/tmp/stayble
# Some dates show in the browser's own time zone, and the container's is UTC.
export TZ=Pacific/Auckland
# Seed each recording afresh, as staging's morning reset does, so dates are current.
tab=$(printf '\t')
while IFS= read -r line; do
  (
    IFS=$tab
    set -f
    exec "$stayble/server" $line
  ) </dev/null >&2
done <"$stayble/seed-commands.tsv"
"$stayble/server" serve --test-sign-in </dev/null >&2 &
cd web
# Vite otherwise shuts down as soon as the recorder finishes reading stdin.
CI=true exec node "$recorder/stayble-record.mjs"
