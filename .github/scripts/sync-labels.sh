#!/usr/bin/env bash
# Creates or updates the labels in .github/labels.yml. Labels that are not listed stay untouched.
#   .github/scripts/sync-labels.sh [owner/repo]     default: groundnote/groundnote
#   DRY_RUN=1 .github/scripts/sync-labels.sh        prints the commands instead of running them
set -euo pipefail

repo="${1:-groundnote/groundnote}"
labels_file="$(dirname "$0")/../labels.yml"

create_label() {
  if [ "${DRY_RUN:-0}" = "1" ]; then
    printf 'gh label create %q --repo %q --color %q --description %q --force\n' "$1" "$repo" "$2" "$3"
    return
  fi
  gh label create "$1" --repo "$repo" --color "$2" --description "$3" --force
}

name=""
color=""
while IFS= read -r line; do
  case "$line" in
    "- name: "*) name="${line#- name: }" ;;
    "  color: "*) color="${line#  color: }" ;;
    "  description: "*)
      if [ -z "$name" ] || [ -z "$color" ]; then
        echo "labels.yml: description without name and color: $line" >&2
        exit 1
      fi
      create_label "$name" "$color" "${line#  description: }"
      name=""
      color=""
      ;;
  esac
done <"$labels_file"
