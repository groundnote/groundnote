#!/usr/bin/env bash
# Prints the CHANGELOG.md section of a version, without its heading.
# Fails if the section is missing or still has no release date.
# With an image digest file (image-digest.txt of the release, one line
# sha256:<64 hex>), appends the image index digest that
# `groundnote sealed manifest verify --expect` compares (architecture.md §16.16, b6);
# a file of another form fails, so no release names a wrong digest.
#   .github/scripts/release-notes.sh <version> [changelog] [image-digest-file]
set -euo pipefail

version="$1"
changelog="${2:-CHANGELOG.md}"
digest_file="${3:-}"

if ! grep -qE "^## \[${version//./\\.}\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$" "$changelog"; then
  echo "$changelog has no section '## [$version] - YYYY-MM-DD'" >&2
  exit 1
fi

digest=""
if [ -n "$digest_file" ]; then
  # Exactly sha256:<64 hex> and at most one newline: 71 or 72 bytes, and the content
  # without its trailing newline matches as a whole, so no second line passes. $(cat)
  # drops NUL bytes, so a file with one counts other bytes once they are removed.
  size="$(wc -c < "$digest_file" | tr -d ' ')"
  size_without_nul="$(tr -d '\000' < "$digest_file" | wc -c | tr -d ' ')"
  digest="$(cat "$digest_file")"
  if { [ "$size" != 71 ] && [ "$size" != 72 ]; } || [ "$size" != "$size_without_nul" ] || ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "$digest_file holds no single line sha256:<64 hex>" >&2
    exit 1
  fi
fi

awk -v heading="## [$version] - " '
  /^## \[/ { printing = (index($0, heading) == 1); next }
  /^\[[^]]+\]: / { printing = 0 }
  printing
' "$changelog"

if [ -n "$digest" ]; then
  cat <<EOF

### Image digest

Image index digest of this release: \`$digest\`, also attached as \`image-digest.txt\`.
Start the container by this digest; \`groundnote sealed manifest verify --expect\` and \`sign --expect\` compare it
with the digest the host reports (docs/guide/host-integrity.md).
EOF
fi
