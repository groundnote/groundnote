#!/bin/sh
# Start script of the operator for `claude` with a subscription token (docs/proposals/setup-first-user.md §2.3, O2 = B).
# Install it as /usr/local/lib/groundnote/claude-with-token (root, 0755); GROUNDNOTE_CLAUDE in the runner units names it.
# Both runners call it with the arguments of `claude -p`; it reads the token of `claude setup-token` from a file, hands it
# to `claude` as CLAUDE_CODE_OAUTH_TOKEN and replaces itself with `claude`. So the token stands only in the environment
# of the `claude` process, never in the runner's. Groundnote never reads or stores it.
#
# GROUNDNOTE_CLAUDE_TOKEN_FILE names the file (default /etc/groundnote/claude-token). The runners pass only PATH, HOME,
# USER, LOGNAME, LANG, TMPDIR and SHELL to this script (src/extraction/claude-cli.ts, CHILD_ENV), so a value set in a
# unit does not arrive here: change the default below, or set it when you call the script by hand.
#
# Never add `set -x` or an echo of the token: stderr ends up in the journal.
set -eu

token_file=${GROUNDNOTE_CLAUDE_TOKEN_FILE:-/etc/groundnote/claude-token}

fail() {
  printf 'claude-with-token: %s\n' "$1" >&2
  exit 1
}

[ -f "$token_file" ] && [ ! -L "$token_file" ] || fail "$token_file is missing or not a regular file"

# GNU stat on Linux, BSD stat on macOS.
meta=$(stat -c '%u %a' -- "$token_file" 2>/dev/null || stat -f '%u %Lp' -- "$token_file") || fail "cannot stat $token_file"
owner=${meta% *}
mode=${meta#* }
[ "$owner" = "$(id -u)" ] || fail "$token_file must belong to the user that runs the runner (uid $(id -u)), not uid $owner"
case $mode in
  400 | 600) ;;
  *) fail "$token_file has mode $mode; it must be 0400 (or 0600)" ;;
esac

CLAUDE_CODE_OAUTH_TOKEN=$(cat -- "$token_file") || fail "cannot read $token_file"
[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || fail "$token_file is empty"
export CLAUDE_CODE_OAUTH_TOKEN

exec claude "$@"
