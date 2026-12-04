#!/bin/sh
# Start script of the operator for `claude` with a subscription token (docs/proposals/setup-first-user.md §2.3, O2 = B).
# Install it as /usr/local/lib/groundnote/claude-with-token (root, 0755); GROUNDNOTE_CLAUDE in the runner units names it.
# Both runners call it with the arguments of `claude -p`; it reads the token of `claude setup-token` from
# /etc/groundnote/claude-token, hands it to `claude` as CLAUDE_CODE_OAUTH_TOKEN and replaces itself with `claude`. So the
# token stands only in the environment of the `claude` process, never in the runner's. Groundnote never reads or stores it.
#
# The token file belongs to root and the group groundnote-claude, mode 0440: both runner users are members of that group
# and read it, nobody else does. Path and program are fixed here on purpose; the runners pass only PATH, HOME, USER,
# LOGNAME, LANG, TMPDIR and SHELL on (src/extraction/claude-cli.ts, CHILD_ENV). Linux only (GNU stat).
#
# The runners discard the stderr of this script (claude-cli.ts, stdio "ignore"): its messages never reach the journal,
# a failure shows there only as a failed call. To read them, start it by hand with the user, group and HOME of a runner
# unit, as in check 1 of examples/runner/README.md:
#   sudo systemd-run --wait --pipe --quiet -p User=groundnote-runner -p SupplementaryGroups=groundnote-claude \
#     -p StateDirectory=groundnote-runner -p StateDirectoryMode=0700 -p NoNewPrivileges=yes -p LimitCORE=0 \
#     -E HOME=/var/lib/groundnote-runner \
#     /usr/local/lib/groundnote/claude-with-token --version
# Never add `set -x` or an echo of the token.
set -eu

token_file=/etc/groundnote/claude-token
token_group=groundnote-claude
claude=/opt/groundnote-runner/bin/claude

fail() {
  printf 'claude-with-token: %s\n' "$1" >&2
  exit 1
}

[ -f "$token_file" ] && [ ! -L "$token_file" ] || fail "$token_file is missing or not a regular file"

# Owner uid, group name and mode, for example "0 groundnote-claude 440".
meta=$(stat -c '%u %G %a' -- "$token_file") || fail "cannot stat $token_file"
owner=${meta%% *}
rest=${meta#* }
group=${rest% *}
mode=${rest##* }
[ "$owner" = 0 ] || fail "$token_file must belong to root, not uid $owner"
[ "$group" = "$token_group" ] || fail "$token_file must have the group $token_group, not $group"
[ "$mode" = 440 ] || fail "$token_file has mode $mode; it must be 0440"

CLAUDE_CODE_OAUTH_TOKEN=$(cat -- "$token_file") || fail "cannot read $token_file; is $(id -un) in the group $token_group?"
[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || fail "$token_file is empty"
export CLAUDE_CODE_OAUTH_TOKEN

exec "$claude" "$@"
