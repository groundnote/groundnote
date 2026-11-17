#!/usr/bin/env bash
# Applies the settings that GitHub's free plan offers only for public repositories: rulesets,
# private vulnerability reporting and secret scanning with push protection. Run it right after
# the repository has been made public; on a private repository every call ends in HTTP 403/404.
# Idempotent: a ruleset is updated in place when one with the same name exists.
set -euo pipefail
cd "$(dirname "$0")/../.."

upsert_ruleset() {
  local name="$1" file="$2" id
  id="$(gh api repos/groundnote/groundnote/rulesets --jq ".[] | select(.name == \"$name\") | .id")"
  if [ -n "$id" ]; then
    gh api -X PUT "repos/groundnote/groundnote/rulesets/$id" --input "$file" --silent
  else
    gh api -X POST repos/groundnote/groundnote/rulesets --input "$file" --silent
  fi
}

upsert_ruleset main .github/rulesets/main.json
upsert_ruleset release-tags .github/rulesets/release-tags.json
# Only the repository admin role (RepositoryRole 5) may create a v* tag; release-tags keeps no bypass.
upsert_ruleset release-tag-creation .github/rulesets/release-tag-creation.json

# The release environment: a maintainer approves every run, and only v* tags may deploy to it.
# Required reviewers need a public repository on the free plan. The reviewer is rubensyv (user id).
gh api -X PUT repos/groundnote/groundnote/environments/release --input .github/environments/release.json --silent
if ! gh api repos/groundnote/groundnote/environments/release/deployment-branch-policies --jq '.branch_policies[] | select(.type == "tag") | .name' | grep -qxF 'v*'; then
  gh api -X POST repos/groundnote/groundnote/environments/release/deployment-branch-policies -f name='v*' -f type=tag --silent
fi

gh api -X PUT repos/groundnote/groundnote/private-vulnerability-reporting --silent
gh api -X PATCH repos/groundnote/groundnote --input .github/security-and-analysis.json --silent
