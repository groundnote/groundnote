#!/usr/bin/env bash
# Checks the licenses an image SBOM declares (docs/release-checklist.md, section 4), so a base
# image or dependency update cannot bring a license in unnoticed:
# - every SPDX license id of a package is one the maintainers accept;
# - a copyleft one has its text in the licenses directory the image ships (NOTICE names them);
# - in an expression of alternatives (A OR B) one accepted alternative is enough;
# - a Debian package (purl pkg:deb) may also carry an id of image-licenses-deb.txt beside this
#   script: syft joins every license its copyright file names with AND, and the image ships that
#   file (/usr/share/doc/<pkg>/copyright) and Debian's texts (/usr/share/common-licenses), so a
#   copyleft id of a Debian package needs no text in the licenses directory;
# - no Windows or macOS build of onnxruntime-node (DirectML) is in the image.
# Packages without a declared license (NOASSERTION) are counted, not failed: the Go modules of
# Litestream and age and the Node binary carry none in the SBOM; NOTICE covers them.
#   .github/scripts/check-image-licenses.sh <sbom.spdx.json> [licenses-dir]
# The SBOM is BuildKit's (`docker buildx build --sbom=true`), an in-toto statement or plain SPDX.
set -euo pipefail
export LC_ALL=C

sbom="$1"
dir="${2:-licenses}"
deb_list="$(dirname "${BASH_SOURCE[0]}")/image-licenses-deb.txt"
deb_ids="$(sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$deb_list" | awk '{ print $1 }')"

permissive() {
  case "$1" in
    0BSD | Apache-2.0 | BSD-2-Clause | BSD-3-Clause | BlueOak-1.0.0 | CC0-1.0 | FTL | ICU | IJG | ISC | MIT | \
      SSH-OpenSSH | Unicode-3.0 | Unlicense | X11 | Zlib | blessing | libpng-2.0 | \
      LicenseRef-Apache-2.0---MIT | LicenseRef-MIT-Apache-2.0) return 0 ;;
  esac
  return 1
}

# The file in the licenses directory a copyleft license needs; empty for any other license.
text_of() {
  case "$1" in
    GPL-2.0-only | GPL-2.0-or-later) echo GPL-2.0-only.txt ;;
    GPL-3.0-or-later) echo GPL-3.0-or-later.txt ;;
    LGPL-2.1-or-later) echo LGPL-2.1-or-later.txt ;;
    LGPL-3.0-or-later) echo LGPL-3.0-or-later.txt ;;
    MPL-2.0) echo MPL-2.0.txt ;;
  esac
}

# 0 when the license id is accepted; a copyleft id only with its text present, unless the
# package is a Debian one ($2 = deb) and the id is on the Debian list.
accepted() {
  permissive "$1" && return 0
  if [ "${2:-}" = deb ]; then
    printf '%s\n' "$deb_ids" | grep -q -x -F -e "$1" && return 0
  fi
  local text
  text="$(text_of "$1")"
  [ -n "$text" ] && [ -f "$dir/$text" ]
}

rows="$(jq -r '(.predicate // .) | .packages[]
  | [.name, (.licenseDeclared // "NOASSERTION"),
     (if any(.externalRefs[]?; .referenceType == "purl" and (.referenceLocator | startswith("pkg:deb/"))) then "deb" else "-" end)]
  | @tsv' "$sbom")"
if [ -z "$rows" ]; then
  echo "no packages in $sbom" >&2
  exit 1
fi

failed=0
unasserted=0
while IFS=$'\t' read -r name expression kind; do
  if [ "$name" = "DirectML Library" ]; then
    echo "DirectML in the image: onnxruntime-node's Windows build was not removed" >&2
    failed=1
    continue
  fi
  if [ "$expression" = NOASSERTION ] || [ "$expression" = NONE ]; then
    unasserted=$((unasserted + 1))
    continue
  fi
  ids="$(printf '%s\n' "$expression" | tr '()' '  ' | tr -s ' ' '\n' | sed '/^$/d' | grep -v -x -E 'AND|OR|WITH' || true)"
  if ! printf '%s\n' "$expression" | grep -q -E ' (AND|WITH) '; then
    ok=1
    for id in $ids; do accepted "$id" "$kind" && ok=0; done
    [ "$ok" -eq 0 ] && continue
  fi
  for id in $ids; do
    if ! accepted "$id" "$kind"; then
      text="$(text_of "$id")"
      if [ -n "$text" ]; then
        echo "$name: $id needs $dir/$text" >&2
      else
        echo "$name: $id is not an accepted license" >&2
      fi
      failed=1
    fi
  done
done <<<"$rows"

echo "packages: $(printf '%s\n' "$rows" | wc -l | tr -d ' '), without a declared license: $unasserted"
exit "$failed"
