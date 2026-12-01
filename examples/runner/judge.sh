#!/bin/sh
# One run of the external sample judge (docs/approval-modes.md section 2, D490); launchd or cron start it once a day.
# GROUNDNOTE_URL and GROUNDNOTE_TOKEN_FILE come from the environment; the arguments are the scopes.
set -eu
exec node "${GROUNDNOTE_HOME:-/opt/groundnote}/dist/extraction/judge-external-main.js" "$@"
