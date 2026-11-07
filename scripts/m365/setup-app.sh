#!/usr/bin/env bash
# Groundnote, way 1 of docs/m365.md: a narrow app of its own, app-only.
#
# Creates (or finds) the app registration and its service principal, sets exactly the Graph
# application permissions Groundnote needs, creates a certificate (default) or a client secret,
# limits mail access in Exchange Online to the named mailboxes (threat model FE12) and prints the
# values for groundnote.json. Idempotent: a second run changes nothing that is already right.
#
#   scripts/m365/setup-app.sh --tenant <tenant-id> --mailbox <address> [--mailbox <address> ...]
#                             [--scope <groundnote scope>] [--name <app name>] [--feeder-id <id>]
#                             [--credential certificate|secret] [--restrict rbac|policy] [--group <address>]
#                             [--app-id <id>] [--no-chats] [--rotate] [--dry-run] [--yes]
#
# An existing app is never taken over by its name: anyone in the tenant may register an app with any
# name. A second run passes --app-id, and the signed-in admin must be the app's only owner.
#
# Needs: az (Azure CLI, signed in to the tenant as an admin who may grant consent), openssl.
# The Exchange step needs pwsh with the ExchangeOnlineManagement module; without it the script
# prints the PowerShell to run. --dry-run only reads and prints what it would change.
#
# Secrets (private key, client secret, client state) appear once, at the very end, and nowhere else.

set -euo pipefail

GRAPH_APP_ID="00000003-0000-0000-c000-000000000000"
NAME="groundnote"
FEEDER_ID="m365"
SCOPE_NAME=""
TENANT=""
CREDENTIAL="certificate"
RESTRICT="rbac"
GROUP=""
CHATS=1
ROTATE=0
DRY_RUN=0
ASSUME_YES=0
MAILBOXES=""
APP_ID_ARG=""

die() { printf 'setup-app: %s\n' "$*" >&2; exit 1; }
note() { printf '%s\n' "$*" >&2; }
usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --tenant|--mailbox|--scope|--name|--app-id|--feeder-id|--credential|--restrict|--group)
      [ $# -ge 2 ] || die "$1 needs a value" ;;
  esac
  case "$1" in
    --tenant) TENANT="${2:-}"; shift 2 ;;
    --mailbox) MAILBOXES="${MAILBOXES} ${2:-}"; shift 2 ;;
    --scope) SCOPE_NAME="${2:-}"; shift 2 ;;
    --name) NAME="${2:-}"; shift 2 ;;
    --app-id) APP_ID_ARG="${2:-}"; shift 2 ;;
    --feeder-id) FEEDER_ID="${2:-}"; shift 2 ;;
    --credential) CREDENTIAL="${2:-}"; shift 2 ;;
    --restrict) RESTRICT="${2:-}"; shift 2 ;;
    --group) GROUP="${2:-}"; shift 2 ;;
    --no-chats) CHATS=0; shift ;;
    --rotate) ROTATE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done

UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
ADDRESS_RE='^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
[[ "$TENANT" =~ $UUID_RE ]] || die "--tenant <tenant id> is required (a GUID, so the script can check it signs in to the right tenant)"
[ -n "${MAILBOXES// /}" ] || die "at least one --mailbox is required"
for m in $MAILBOXES; do [[ "$m" =~ $ADDRESS_RE ]] || die "not a mail address: $m"; done
[[ "$NAME" =~ ^[A-Za-z0-9][A-Za-z0-9\ ._-]{0,60}$ ]] || die "--name may hold letters, digits, space, dot, dash and underscore"
[[ "$FEEDER_ID" =~ ^[a-z][a-z0-9-]{0,38}[a-z0-9]$ ]] || die "--feeder-id must be a Groundnote feeder id (lowercase, digits, dash)"
case "$CREDENTIAL" in certificate|secret) ;; *) die "--credential is certificate or secret" ;; esac
case "$RESTRICT" in rbac|policy) ;; *) die "--restrict is rbac or policy" ;; esac
[ -z "$APP_ID_ARG" ] || [[ "$APP_ID_ARG" =~ $UUID_RE ]] || die "--app-id must be the app's client id (a GUID)"
if [ "$RESTRICT" = policy ]; then [[ "$GROUP" =~ $ADDRESS_RE ]] || die "--restrict policy needs --group <mail-enabled security group holding the mailboxes>"; fi

command -v az >/dev/null 2>&1 || die "az (Azure CLI) is required: https://learn.microsoft.com/cli/azure/install-azure-cli"
command -v openssl >/dev/null 2>&1 || die "openssl is required"

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# Every change goes through here: printed, and skipped in a dry run.
change() {
  note "+ $*"
  if [ "$DRY_RUN" -eq 1 ]; then return 0; fi
  "$@"
}

# --- 1. the right tenant ------------------------------------------------------------------------
SIGNED_IN="$(az account show --query tenantId -o tsv 2>/dev/null || true)"
[ -n "$SIGNED_IN" ] || die "az is not signed in: run az login --tenant $TENANT --allow-no-subscriptions"
[ "$(printf '%s' "$SIGNED_IN" | tr 'A-F' 'a-f')" = "$(printf '%s' "$TENANT" | tr 'A-F' 'a-f')" ] || die "az is signed in to tenant $SIGNED_IN, not $TENANT: nothing was changed"

# --- 2. which app: a new one, or exactly the one named by --app-id -----------------------------
ME="$(az ad signed-in-user show --query id -o tsv)"
NAMED="$(az ad app list --filter "displayName eq '$NAME'" --query "[].appId" -o tsv)"
if [ -n "$APP_ID_ARG" ]; then
  FOUND="$(az ad app show --id "$APP_ID_ARG" --query appId -o tsv 2>/dev/null || true)"
  [ "$(printf '%s' "$FOUND" | tr 'A-F' 'a-f')" = "$(printf '%s' "$APP_ID_ARG" | tr 'A-F' 'a-f')" ] || die "no app with client id $APP_ID_ARG in this tenant: nothing was changed"
  OWNERS="$(az ad app owner list --id "$APP_ID_ARG" --query "[].id" -o tsv | sort -u)"
  # Another owner could hold a credential of the app and use every right this script grants.
  [ "$OWNERS" = "$ME" ] || die "the app $APP_ID_ARG must have exactly one owner, you; it has: ${OWNERS:-none}. Remove the others (or start with a new --name): nothing was changed"
  APP_ID="$APP_ID_ARG"
  EXISTING_APP=1
  SECRETS="$(az ad app credential list --id "$APP_ID" --query "length(@)" -o tsv)"
  CERTS="$(az ad app credential list --id "$APP_ID" --cert --query "length(@)" -o tsv)"
  note "existing app $APP_ID, owner: you, credentials: ${SECRETS:-0} secret(s), ${CERTS:-0} certificate(s); remove any you do not know before continuing"
else
  [ -z "$NAMED" ] || die "an app named \"$NAME\" exists already ($(printf '%s' "$NAMED" | tr '\n' ' ')): this script never takes over an app by its name, since anyone in the tenant may register one. Check its owners and credentials, then pass --app-id <id>, or choose another --name: nothing was changed"
  APP_ID="<new app id>"
  EXISTING_APP=0
  note "a new app \"$NAME\" will be created, owned by you"
fi

note "tenant $TENANT, mailboxes:$MAILBOXES, credential $CREDENTIAL, restriction $RESTRICT, chats $([ "$CHATS" -eq 1 ] && echo on || echo off)$([ "$DRY_RUN" -eq 1 ] && echo ', dry run')"
if [ "$DRY_RUN" -eq 0 ] && [ "$ASSUME_YES" -eq 0 ]; then
  printf 'Continue? [y/N] ' >&2
  read -r answer
  [ "$answer" = y ] || [ "$answer" = Y ] || die "stopped, nothing was changed"
fi

if [ "$EXISTING_APP" -eq 0 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    change az ad app create --display-name "$NAME" --sign-in-audience AzureADMyOrg
  else
    note "+ az ad app create --display-name $NAME --sign-in-audience AzureADMyOrg"
    APP_ID="$(az ad app create --display-name "$NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv)"
  fi
fi

SP_ID=""
if [ "$APP_ID" != "<new app id>" ]; then
  SP_ID="$(az ad sp list --filter "appId eq '$APP_ID'" --query "[0].id" -o tsv 2>/dev/null || true)"
fi
if [ -z "$SP_ID" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    change az ad sp create --id "$APP_ID"
    SP_ID="<new service principal id>"
  else
    note "+ az ad sp create --id $APP_ID"
    SP_ID="$(az ad sp create --id "$APP_ID" --query id -o tsv)"
  fi
fi

# --- 3. exactly the permissions needed ------------------------------------------------------------
GRAPH_SP_ID="$(az ad sp show --id "$GRAPH_APP_ID" --query id -o tsv)"
role_id() { az ad sp show --id "$GRAPH_APP_ID" --query "appRoles[?value=='$1'].id | [0]" -o tsv; }
MAIL_READ="$(role_id Mail.Read)"
CHAT_READ_ALL="$(role_id Chat.Read.All)"
[[ "$MAIL_READ" =~ $UUID_RE ]] || die "Graph has no application role Mail.Read in this tenant"
[[ "$CHAT_READ_ALL" =~ $UUID_RE ]] || die "Graph has no application role Chat.Read.All in this tenant"

# With RBAC for Applications the mail right comes from Exchange, scoped; an Entra grant of Mail.Read
# would add an unscoped right on top of it (Microsoft: the two are additive). So rbac never grants it.
WANTED=""
[ "$RESTRICT" = policy ] && WANTED="$MAIL_READ"
[ "$CHATS" -eq 1 ] && WANTED="$WANTED $CHAT_READ_ALL"
WANTED="$(printf '%s\n' $WANTED | sed '/^$/d' | sort)"

ACCESS='[{"resourceAppId":"'"$GRAPH_APP_ID"'","resourceAccess":['
SEP=""
for role in $WANTED; do ACCESS="$ACCESS$SEP{\"id\":\"$role\",\"type\":\"Role\"}"; SEP=","; done
ACCESS="$ACCESS]}]"
[ -z "$WANTED" ] && ACCESS="[]"
printf '%s' "$ACCESS" > "$WORK/access.json"

HAVE=""
if [ "$APP_ID" != "<new app id>" ]; then
  HAVE="$(az ad app show --id "$APP_ID" --query "requiredResourceAccess[].resourceAccess[].id" -o tsv | sort)"
fi
if [ "$HAVE" != "$WANTED" ]; then
  change az ad app update --id "$APP_ID" --required-resource-accesses "@$WORK/access.json"
else
  note "permissions already exactly as needed"
fi

# Grants that exist on the service principal but are not wanted are removed: an old Mail.Read
# grant would leave the app reading every mailbox of the tenant.
if [ "$SP_ID" != "<new service principal id>" ]; then
  ASSIGNED="$(az rest --method GET --url "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments" --query "value[?resourceId=='$GRAPH_SP_ID'].[id,appRoleId]" -o tsv)"
  printf '%s\n' "$ASSIGNED" | while read -r assignment role; do
    [ -n "${assignment:-}" ] || continue
    if ! grep -qx "$role" <<< "$WANTED"; then
      change az rest --method DELETE --url "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments/$assignment"
    fi
  done
  for role in $WANTED; do
    if ! awk '{print $2}' <<< "$ASSIGNED" | grep -qx "$role"; then
      printf '{"principalId":"%s","resourceId":"%s","appRoleId":"%s"}' "$SP_ID" "$GRAPH_SP_ID" "$role" > "$WORK/grant-$role.json"
      change az rest --method POST --url "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments" --body "@$WORK/grant-$role.json"
    fi
  done
else
  for role in $WANTED; do change az rest --method POST --url "https://graph.microsoft.com/v1.0/servicePrincipals/$SP_ID/appRoleAssignments" --body "appRoleId=$role"; done
fi

# --- 4. Exchange Online: only the named mailboxes --------------------------------------------
FILTER=""
for m in $MAILBOXES; do FILTER="${FILTER:+$FILTER -or }PrimarySmtpAddress -eq '$m'"; done
SCOPE_ID="groundnote-$FEEDER_ID"
PS="$WORK/exchange.ps1"
{
  echo '$ErrorActionPreference = "Stop"'
  echo 'Import-Module ExchangeOnlineManagement'
  echo 'Connect-ExchangeOnline -ShowBanner:$false'
  if [ "$RESTRICT" = rbac ]; then
    echo "if (-not (Get-ServicePrincipal -Identity '$APP_ID' -ErrorAction SilentlyContinue)) { New-ServicePrincipal -AppId '$APP_ID' -ObjectId '$SP_ID' -DisplayName '$NAME' }"
    echo "if (Get-ManagementScope -Identity '$SCOPE_ID' -ErrorAction SilentlyContinue) { Set-ManagementScope -Identity '$SCOPE_ID' -RecipientRestrictionFilter \"$FILTER\" } else { New-ManagementScope -Name '$SCOPE_ID' -RecipientRestrictionFilter \"$FILTER\" }"
    echo "if (-not (Get-ManagementRoleAssignment -Identity '$SCOPE_ID-mail' -ErrorAction SilentlyContinue)) { New-ManagementRoleAssignment -Name '$SCOPE_ID-mail' -Role 'Application Mail.Read' -App '$APP_ID' -CustomResourceScope '$SCOPE_ID' }"
    for m in $MAILBOXES; do echo "Test-ServicePrincipalAuthorization -Identity '$APP_ID' -Resource '$m' | Format-Table RoleName,InScope"; done
  else
    echo "if (-not (Get-ApplicationAccessPolicy | Where-Object { \$_.AppId -eq '$APP_ID' })) { New-ApplicationAccessPolicy -AppId '$APP_ID' -PolicyScopeGroupId '$GROUP' -AccessRight RestrictAccess -Description 'Groundnote: only the mailboxes of $GROUP' }"
    for m in $MAILBOXES; do echo "Test-ApplicationAccessPolicy -Identity '$m' -AppId '$APP_ID' | Format-Table AccessCheckResult"; done
  fi
  echo 'Disconnect-ExchangeOnline -Confirm:$false'
} > "$PS"

EXCHANGE_DONE=0
if [ "$DRY_RUN" -eq 0 ] && command -v pwsh >/dev/null 2>&1; then
  note "+ pwsh -NoProfile -File exchange.ps1 (signs in to Exchange Online in the browser)"
  if pwsh -NoProfile -File "$PS"; then EXCHANGE_DONE=1; else note "the Exchange step failed (module ExchangeOnlineManagement missing, sign-in cancelled or no Exchange admin)"; fi
fi
if [ "$EXCHANGE_DONE" -eq 0 ]; then
  note ""
  note "Exchange step: run this in PowerShell with the ExchangeOnlineManagement module, as an Exchange admin."
  note "Until it ran, the mail right is missing (rbac) or not limited (policy):"
  cat "$PS" >&2
fi

# --- 5. credential, after Exchange, so a failed Exchange step leaves no unseen credential ----------------------------------------------------------------------------
SECRET_LINE=""
if [ "$APP_ID" = "<new app id>" ]; then
  EXISTING=0
elif [ "$CREDENTIAL" = certificate ]; then
  EXISTING="$(az ad app credential list --id "$APP_ID" --cert --query "length(@)" -o tsv)"
else
  EXISTING="$(az ad app credential list --id "$APP_ID" --query "length(@)" -o tsv)"
fi
if [ "${EXISTING:-0}" -gt 0 ] && [ "$ROTATE" -eq 0 ]; then
  note "a $CREDENTIAL exists already and stays; pass --rotate for a new one (the old one keeps working until it expires or is removed)"
elif [ "$CREDENTIAL" = certificate ]; then
  change openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 -subj "/CN=$NAME" -keyout "$WORK/key.pem" -out "$WORK/cert.pem"
  change az ad app credential reset --id "$APP_ID" --cert "@$WORK/cert.pem" --append
  if [ "$DRY_RUN" -eq 0 ]; then
    SECRET_LINE="GROUNDNOTE_FEEDER_$(printf '%s' "$FEEDER_ID" | tr 'a-z-' 'A-Z_')_CLIENT_CERTIFICATE=$(cat "$WORK/key.pem" "$WORK/cert.pem" | base64 | tr -d '\n')"
  fi
else
  note "+ az ad app credential reset --id $APP_ID --append --display-name groundnote --years 1"
  if [ "$DRY_RUN" -eq 0 ]; then
    SECRET_LINE="GROUNDNOTE_FEEDER_$(printf '%s' "$FEEDER_ID" | tr 'a-z-' 'A-Z_')_CLIENT_SECRET=$(az ad app credential reset --id "$APP_ID" --append --display-name groundnote --years 1 --query password -o tsv)"
  fi
fi


# Consent: the grants above are the admin consent for application permissions. Show what the app holds.
if [ "$CHATS" -eq 1 ]; then
  note ""
  note "note: Chat.Read.All cannot be limited to mailboxes; the app can read every chat of the tenant (docs/m365.md)."
fi

# --- 6. values for Groundnote ------------------------------------------------------------------
STATE_NAME="GROUNDNOTE_FEEDER_$(printf '%s' "$FEEDER_ID" | tr 'a-z-' 'A-Z_')_CLIENT_STATE"
FOLDERS='["inbox", "sentitems"]'
BOXES=""
for m in $MAILBOXES; do BOXES="${BOXES:+$BOXES, }{\"address\": \"$m\", \"scope\": \"${SCOPE_NAME:-<scope>}\", \"folders\": $FOLDERS, \"chats\": $([ "$CHATS" -eq 1 ] && echo true || echo false)}"; done
cat <<EOF

groundnote.json, feeders[]:
  {"id": "$FEEDER_ID", "kind": "graph", "tenant_id": "$TENANT", "client_id": "$APP_ID",
   "mailboxes": [$BOXES]}

public_url in groundnote.json must be https (Graph sends its notifications there).
EOF

if [ "$DRY_RUN" -eq 1 ]; then
  note ""
  note "dry run: nothing was changed and no secret was made."
  exit 0
fi

if [ -z "$SECRET_LINE" ] && [ "$EXISTING_APP" -eq 1 ]; then
  note ""
  note "no secret was made: keep $STATE_NAME and the $CREDENTIAL you stored at the first run, or run again with --rotate."
  exit 0
fi

cat <<EOF

=== Secrets: shown once, not stored by this script. Put them into the service's environment
=== (or its secret store) now; do not paste them into chat, tickets or the repository.
EOF
# A client state only for a new app: running subscriptions carry the old one, and --rotate renews the credential only.
if [ "$EXISTING_APP" -eq 0 ]; then
  printf '%s=%s\n' "$STATE_NAME" "$(openssl rand -hex 32)"
fi
if [ -n "$SECRET_LINE" ]; then
  printf '%s\n' "$SECRET_LINE"
else
  note "(no new $CREDENTIAL was made: keep the value you stored at the first run, or run again with --rotate)"
fi
