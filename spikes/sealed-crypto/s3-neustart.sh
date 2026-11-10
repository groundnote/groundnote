#!/bin/zsh
# Spike S3, reboot probe: does the always-on holder key ("after first unlock", no user presence) on the
# Mac mini decrypt again after a reboot and the first login, with the screen locked, over SSH?
# Run on the MacBook:  zsh ~/.groundnote-spike/s3-neustart.sh vorher   (before the reboot)
#                      zsh ~/.groundnote-spike/s3-neustart.sh nachher  (after login and screen lock)
# Invented test value only; prints exit codes, never key material.
set -u
log="$HOME/.groundnote-spike/s3-neustart-result.txt"
note() { print -r -- "$*" | tee -a "$log"; }
remote() { ssh -o BatchMode=yes -o ConnectTimeout=10 mini "$@"; }

case "${1:-}" in
  vorher)
    : > "$log"
    note "vorher $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    remote 'cd ~/.groundnote-spike && test -f afu.key && test -f afu.pub' || { note "afu.key/afu.pub fehlen am Mini"; exit 1; }
    remote 'cd ~/.groundnote-spike && umask 077 && printf "Erfundener Neustartwert 12 345 678 901\n" | /opt/homebrew/bin/age -r "$(cat afu.pub)" -o neustart.age && /opt/homebrew/bin/age -d -i afu.key neustart.age >/dev/null; echo decrypt_exit=$?' | tee -a "$log"
    remote 'echo boot=$(sysctl -n kern.boottime | cut -d, -f1); ioreg -n Root -d1 -a | grep -A1 CGSSessionScreenIsLocked | tail -1 | tr -d "\t"' | tee -a "$log"
    ;;
  nachher)
    note "nachher $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    remote 'echo boot=$(sysctl -n kern.boottime | cut -d, -f1); ioreg -n Root -d1 -a | grep -A1 CGSSessionScreenIsLocked | tail -1 | tr -d "\t"' | tee -a "$log"
    remote 'cd ~/.groundnote-spike && /opt/homebrew/bin/age -d -i afu.key neustart.age >/dev/null; echo decrypt_exit=$?' | tee -a "$log"
    note "Ergebnis: $log"
    ;;
  *) print "usage: s3-neustart.sh vorher|nachher" >&2; exit 2 ;;
esac
