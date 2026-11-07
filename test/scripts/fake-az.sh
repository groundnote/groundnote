#!/usr/bin/env bash
# A stand-in for the Azure CLI: answers only what scripts/m365/setup-app.sh asks, keeps its state in
# $FAKE_AZ_STATE and logs every call to $FAKE_AZ_STATE/calls. It never reaches a network.
set -euo pipefail
S="$FAKE_AZ_STATE"
APP=11111111-1111-4111-8111-111111111111
SP=22222222-2222-4222-8222-222222222222
GRAPHSP=33333333-3333-4333-8333-333333333333
MAIL=810c84a8-4a9e-49e6-bf7d-12d183f40d01
CHAT=6b7d71aa-70aa-4810-a8d9-5d9fb2830017
printf '%s\n' "$*" >> "$S/calls"
ME=44444444-4444-4444-8444-444444444444
touch "$S/access" "$S/assignments" "$S/certs" "$S/secrets"
[ -f "$S/owners" ] || printf '%s\n' "$ME" > "$S/owners"
args="$*"
case "$args" in
  "account show"*) printf '%s\n' "$FAKE_AZ_TENANT" ;;
  "ad signed-in-user show"*) printf '%s\n' "$ME" ;;
  "ad app list"*) [ -f "$S/app" ] && [[ "$args" == *"displayName eq '$(cat "$S/app")'"* ]] && printf '%s\n' "$APP" || true ;;
  "ad app create"*) name="${args#*--display-name }"; printf '%s' "${name%% --sign-in-audience*}" > "$S/app"; printf '%s\n' "$APP" ;;
  "ad app owner list"*) cat "$S/owners" ;;
  "ad app show --id $APP --query appId"*) [ -f "$S/app" ] && printf '%s\n' "$APP" || exit 3 ;;
  "ad app show --id "*"--query appId"*) exit 3 ;;
  "ad sp list"*) [ -f "$S/sp" ] && printf '%s\n' "$SP" || true ;;
  "ad sp create"*) touch "$S/sp"; printf '%s\n' "$SP" ;;
  *"--query id -o tsv"*) [ "$2" = sp ] && printf '%s\n' "$GRAPHSP" ;;
  *"Mail.Read"*) printf '%s\n' "$MAIL" ;;
  *"Chat.Read.All"*) printf '%s\n' "$CHAT" ;;
  "ad app show"*) cat "$S/access" ;;
  "ad app update"*) file="${args##*@}"; grep -oE '[0-9a-f]{8}-[0-9a-f-]{27}' "$file" | grep -v 00000003-0000-0000-c000-000000000000 > "$S/access" || : > "$S/access" ;;
  "rest --method GET"*) cat "$S/assignments" ;;
  "rest --method POST"*) file="${args##*@}"; role="$(grep -oE '"appRoleId":"[^"]+"' "$file" | cut -d'"' -f4)"; printf 'assign-%s\t%s\n' "$role" "$role" >> "$S/assignments" ;;
  "rest --method DELETE"*) id="${args##*/}"; grep -v "^$id	" "$S/assignments" > "$S/assignments.new" || true; mv "$S/assignments.new" "$S/assignments" ;;
  "ad app credential list"*"--cert"*) grep -c . "$S/certs" || true ;;
  "ad app credential list"*) grep -c . "$S/secrets" || true ;;
  "ad app credential reset"*"--cert"*) echo cert >> "$S/certs" ;;
  "ad app credential reset"*) echo secret >> "$S/secrets"; printf 'secret-value-never-in-stderr\n' ;;
  *) echo "fake az: unknown call: $args" >&2; exit 9 ;;
esac
