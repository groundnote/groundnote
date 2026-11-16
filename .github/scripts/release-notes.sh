#!/usr/bin/env bash
# Prints the CHANGELOG.md section of a version, without its heading.
# Fails if the section is missing or still has no release date.
# With an image digest file (image-digest.txt of the release, one line
# sha256:<64 hex>), appends the image index digest that
# `groundnote sealed manifest verify --expect` compares (architecture.md §16.16, b6);
# a file of another form fails, so no release names a wrong digest.
# With an attestation file (attestation.txt, attached only to a release without a
# build provenance attestation, one line "not attested: <reason>"), appends that the
# release is not attested and why; a file of another form fails (docs/releasing.md).
#   .github/scripts/release-notes.sh <version> [changelog] [image-digest-file] [attestation-file]
set -euo pipefail
export LC_ALL=C

version="$1"
changelog="${2:-CHANGELOG.md}"
digest_file="${3:-}"
attestation_file="${4:-}"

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

not_attested=""
if [ -n "$attestation_file" ]; then
  # One line "not attested: <reason>" of printable ASCII without a backtick, the reason
  # starting with a visible character, at most
  # 256 bytes and one newline; NUL bytes are counted as for the digest file.
  size="$(wc -c < "$attestation_file" | tr -d ' ')"
  size_without_nul="$(tr -d '\000' < "$attestation_file" | wc -c | tr -d ' ')"
  not_attested="$(cat "$attestation_file")"
  newlines="$(tr -cd '\n' < "$attestation_file" | wc -c | tr -d ' ')"
  if [ "$size" -gt 256 ] || [ "$size" != "$size_without_nul" ] || [ "$newlines" -gt 1 ] \
    || ! [[ "$not_attested" =~ ^not\ attested:\ [[:graph:]][[:print:]]*$ ]] || [[ "$not_attested" == *'`'* ]]; then
    echo "$attestation_file holds no single line 'not attested: <reason>'" >&2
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

if [ -n "$not_attested" ]; then
  cat <<EOF

### Build provenance

This release has no build provenance attestation; \`gh attestation verify\` finds none for its digest. The attached
\`attestation.txt\` says why: \`$not_attested\`.
EOF
fi
