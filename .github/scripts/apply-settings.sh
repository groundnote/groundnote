#!/usr/bin/env bash
# Applies the repository settings that work while groundnote/groundnote is private on the free plan.
# Idempotent: every command sets a target state, running it twice changes nothing.
# Labels are applied separately by .github/scripts/sync-labels.sh.
# The settings that need a public repository are in .github/scripts/apply-public-settings.sh.
set -euo pipefail

# Merging: squash only (keeps main linear), delete head branches, offer "Update branch".
gh repo edit groundnote/groundnote --enable-squash-merge --enable-merge-commit=false --enable-rebase-merge=false --delete-branch-on-merge --allow-update-branch
gh api -X PATCH repos/groundnote/groundnote -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY --silent

# Features: Discussions take questions (see SUPPORT.md), the wiki stays off (docs live in docs/).
gh repo edit groundnote/groundnote --enable-discussions --enable-wiki=false

# About box.
gh repo edit groundnote/groundnote --homepage https://groundnote.dev --description "Self-hosted MCP server that keeps the rules from your meetings and mail with quote, source and date, so your assistant can find them again."
gh repo edit groundnote/groundnote --add-topic mcp,mcp-server,model-context-protocol,self-hosted,typescript,sqlite,hono,provenance,knowledge-base,meeting-notes,email,full-text-search

# Dependabot alerts and security updates (free for private repositories).
gh api -X PUT repos/groundnote/groundnote/vulnerability-alerts --silent
gh api -X PUT repos/groundnote/groundnote/automated-security-fixes --silent

# Actions: workflows get a read-only token by default and cannot approve pull requests.
gh api -X PUT repos/groundnote/groundnote/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false --silent
