#!/usr/bin/env bash
# Checks that every commit in BASE..HEAD carries a Signed-off-by trailer for its author.
# Merge commits and commits written by bots are skipped, as in modelcontextprotocol/servers.
#   .github/scripts/check-dco.sh <base-sha> <head-sha>
set -euo pipefail

base="$1"
head="$2"
failed=0

# A separate assignment, so an invalid range stops the script instead of passing with no commits.
commits="$(git rev-list --no-merges "$base..$head")"

for commit in $commits; do
  author_email="$(git log -1 --format=%ae "$commit")"
  case "$author_email" in
    *"[bot]@users.noreply.github.com") continue ;;
  esac
  if git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$commit" |
    grep -iqF -- "<$author_email>"; then
    continue
  fi
  echo "::error::$commit has no Signed-off-by line for its author $author_email"
  failed=1
done

if [ "$failed" -ne 0 ]; then
  echo "Sign off with 'git commit -s'; for existing commits use 'git rebase --signoff $base'." >&2
  exit 1
fi
echo "All commits in $base..$head are signed off."
