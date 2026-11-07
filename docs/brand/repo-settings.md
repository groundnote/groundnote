# Repository settings

Prepared for github.com/groundnote/groundnote. Nothing here is set automatically; a maintainer
applies it in the repository settings or with `gh`.

## About

- **Description** (one sentence, 350 characters at most):
  `Self-hosted MCP server that keeps the rules from your meetings and mail with quote, source and date, so your assistant can find them again.`
- **Website:** `https://groundnote.dev`
- **Topics:** `mcp`, `mcp-server`, `model-context-protocol`, `knowledge-base`, `meeting-notes`,
  `email`, `provenance`, `self-hosted`, `sqlite`, `full-text-search`, `typescript`, `hono`
- Show "Releases" and "Packages" on the page once the first release exists; hide "Deployments".

```sh
gh repo edit groundnote/groundnote \
  --description "Self-hosted MCP server that keeps the rules from your meetings and mail with quote, source and date, so your assistant can find them again." \
  --homepage https://groundnote.dev \
  --add-topic mcp,mcp-server,model-context-protocol,knowledge-base,meeting-notes,email,provenance,self-hosted,sqlite,full-text-search,typescript,hono
```

## Images

- **Social preview:** upload `assets/brand/social-preview.png` (1280 × 640) under Settings →
  General → Social preview. There is no API for this, so it has to be done in the browser.
- **Organisation avatar:** `assets/brand/avatar.png` (500 × 500) under the organisation's
  Settings → Profile.

## Order

Rulesets, secret scanning and Private Vulnerability Reporting need a public repository on the free
plan (the rulesets API answers 403 while the repository is private). Do the steps in this order:
secrets and history check, make the repository public, then everything below.

```sh
gh repo edit groundnote/groundnote --visibility public --accept-visibility-change-consequences
```

## Features

- Issues on, with the forms in `.github/ISSUE_TEMPLATE/` (blank issues are off).
- Discussions and Wiki off until there are people to answer in them.
- Labels from `.github/labels.yml`:

```sh
.github/scripts/sync-labels.sh groundnote/groundnote
```

## Merging

Squash and rebase only, so the history stays linear, and merged branches are deleted.

```sh
gh repo edit groundnote/groundnote --enable-squash-merge --enable-rebase-merge \
  --enable-merge-commit=false --delete-branch-on-merge --enable-wiki=false
```

## Ruleset for main

Pull request required, checks `ci` and `dco` required, no force push, no deletion, linear history.
`required_approving_review_count` is 0 and code owner review is off, because GitHub does not let an
author approve their own pull request and there is one maintainer. Raise both when there is a
second one. Nobody has a bypass.

```sh
gh api -X POST repos/groundnote/groundnote/rulesets --input - <<'JSON'
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "required_linear_history" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": true,
        "allowed_merge_methods": ["squash", "rebase"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [{ "context": "ci" }, { "context": "dco" }]
      }
    }
  ]
}
JSON
```

The check `ci` is a job in `.github/workflows/ci.yml` that needs all the others, so the ruleset does
not change when a job is renamed. `dco` comes from `.github/workflows/dco.yml`.

## Security

```sh
# Secret scanning with push protection
gh api -X PATCH repos/groundnote/groundnote --input - <<'JSON'
{
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}
JSON

# Dependabot alerts and security updates
gh api -X PUT repos/groundnote/groundnote/vulnerability-alerts
gh api -X PUT repos/groundnote/groundnote/automated-security-fixes

# Private Vulnerability Reporting, one of the two ways in SECURITY.md
gh api -X PUT repos/groundnote/groundnote/private-vulnerability-reporting

# Workflows get a read-only token unless they ask for more
gh api -X PUT repos/groundnote/groundnote/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
```

## Release environment

`release.yml` waits for the `release` environment, which only `v*` tags may use and one maintainer
has to approve.

```sh
gh api -X PUT repos/groundnote/groundnote/environments/release --input - <<JSON
{
  "reviewers": [{ "type": "User", "id": $(gh api users/rubensyv --jq .id) }],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
JSON
gh api -X POST repos/groundnote/groundnote/environments/release/deployment-branch-policies \
  -f name='v*' -f type=tag
```

After the first release, set the package `groundnote` to public under the organisation's
Packages → Package settings. There is no API for this.

## Organisation

```sh
# New members can read, not write
gh api -X PATCH orgs/groundnote -f default_repository_permission=read
```

- **Two-factor authentication required:** Organisation settings → Authentication security. There is
  no API to set it (`two_factor_requirement_enabled` can only be read). Check it with
  `gh api orgs/groundnote --jq .two_factor_requirement_enabled`.

## Outside GitHub

- Mail: `security@groundnote.dev` and `conduct@groundnote.dev` forward to the maintainer, see
  [`site/README.md`](../../site/README.md).
- MCP Registry: a DNS TXT record on `groundnote.dev` proves the name, see
  [`docs/releasing.md`](../releasing.md).
