#!/bin/sh
# One tick of the external extraction runner (docs/memory.md §2); launchd or cron start it every few minutes.
# GROUNDNOTE_URL and GROUNDNOTE_TOKEN_FILE come from the environment; the arguments are the scopes.
set -eu
exec node "${GROUNDNOTE_HOME:-/opt/groundnote}/dist/extraction/external-main.js" "$@"
