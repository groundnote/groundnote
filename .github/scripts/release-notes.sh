#!/usr/bin/env bash
# Prints the CHANGELOG.md section of a version, without its heading.
# Fails if the section is missing or still has no release date.
#   .github/scripts/release-notes.sh <version> [changelog]
set -euo pipefail

version="$1"
changelog="${2:-CHANGELOG.md}"

if ! grep -qE "^## \[${version//./\\.}\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$" "$changelog"; then
  echo "$changelog has no section '## [$version] - YYYY-MM-DD'" >&2
  exit 1
fi

awk -v heading="## [$version] - " '
  /^## \[/ { printing = (index($0, heading) == 1); next }
  /^\[[^]]+\]: / { printing = 0 }
  printing
' "$changelog"
