#!/bin/sh
# Container entrypoint. The image starts as root only so a mounted disk (owned by root on Render)
# can be handed to the unprivileged user; every command then runs as `node`, never as root.
set -eu
if [ "$(id -u)" = "0" ]; then
  dir="${STORAGE_DIR:-/app/.storage}"
  mkdir -p "$dir"
  chown -R node:node "$dir"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
