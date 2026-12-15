#!/bin/sh
# Single-container start for the private staging copy: web + job worker in one service, with
# uploads on a mounted disk (STORAGE_BACKEND=local, STORAGE_DIR). Production keeps separate
# services and S3; see docs/DEPLOY.md.
set -eu

# Render tells the service its own public address; use it unless one was set by hand.
if [ -z "${APP_URL:-}" ] && [ -n "${RENDER_EXTERNAL_URL:-}" ]; then
  export APP_URL="$RENDER_EXTERNAL_URL"
fi

# First boot only: create the organization and the owner invite when asked to by the environment.
# The script refuses once any organization exists, so leaving the variable set is harmless.
if [ -n "${BOOTSTRAP_OWNER_EMAIL:-}" ]; then
  pnpm -s bootstrap:owner --org "${BOOTSTRAP_ORG_NAME:-Teamwork Bloomington (staging)}" \
    --slug "${BOOTSTRAP_ORG_SLUG:-teamwork-staging}" \
    --email "$BOOTSTRAP_OWNER_EMAIL" --name "${BOOTSTRAP_OWNER_NAME:-Owner}" || true
fi

# Job worker in the background, restarted if it exits. The web server is the main process, so the
# service's health follows the web server.
(
  while true; do
    pnpm jobs:work || true
    echo '{"level":"error","msg":"worker_exited_restarting_in_10s"}'
    sleep 10
  done
) &

exec node_modules/.bin/next start -p "${PORT:-3000}" -H 0.0.0.0
