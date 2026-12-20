#!/bin/sh
set -eu
cmp bun.lock /opt/stayble/bun.lock >&2
cp -a /opt/stayble/node_modules .
cp -a /opt/stayble/web/node_modules web/
cp /opt/stayble/api/*.ts web/src/lib/api/
/opt/stayble/server serve --data-dir /tmp/stayble </dev/null >&2 &
cd web
# Vite otherwise shuts down as soon as the recorder finishes reading stdin.
CI=true RECORD_ORIGIN=http://login.localhost:4173 exec node /opt/recorder/stayble-record.mjs
