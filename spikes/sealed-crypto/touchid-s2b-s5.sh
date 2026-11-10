#!/bin/zsh
# Spike S2b + S5 on the MacBook (needs a person at the Touch ID sensor, about 3 minutes).
# Everything uses invented test values; the key lives in ~/.groundnote-spike and is deleted at the end.
# The script records exit codes, timings and what the person saw; no key material is printed.
set -u
setopt pipefail
zmodload zsh/datetime

repo=${0:A:h:h:h}
dir="$HOME/.groundnote-spike/touchid"
log="$HOME/.groundnote-spike/touchid-result.txt"
age=/opt/homebrew/bin/age
plugin=/opt/homebrew/bin/age-plugin-se
umask 077
rm -rf -- "$dir"
mkdir -p "$dir"
: > "$log"
note() { print -r -- "$*" | tee -a "$log"; }
ask() { local answer; print -n -- "$1 " ; read -r answer; note "Q: $1 A: $answer"; }

note "S2b/S5 $(date -u +%Y-%m-%dT%H:%M:%SZ) $($age --version) plugin $($plugin --version)"

print "\n1/6 Key with current-biometry (tag recipient). Watch whether Touch ID is asked already now."
t0=$EPOCHREALTIME
$plugin keygen --access-control=current-biometry --recipient-type=tag -o "$dir/bio.key" >/dev/null 2>"$dir/err"
note "keygen exit=$? seconds=$(( EPOCHREALTIME - t0 )) stderr=$(head -c 200 "$dir/err")"
ask "Touch ID beim Erzeugen abgefragt? (ja/nein)"
recipient=$($plugin recipients -i "$dir/bio.key" --recipient-type=tag)
note "recipient type: ${recipient[1,8]}"

/opt/homebrew/bin/age-keygen -o "$dir/recovery.key" 2>/dev/null
recovery=$(/opt/homebrew/bin/age-keygen -y "$dir/recovery.key")
for n in 1 2 3; do
  print -r -- "Erfundener Testwert $n: 86 095 742 71$n" > "$dir/plain$n.txt"
  "$repo/node_modules/.bin/tsx" "$repo/spikes/sealed-crypto/encrypt.ts" "$recipient" "$dir/plain$n.txt" "$dir/c$n.age" "$recovery" >/dev/null
done
note "3 files encrypted with typage to tag + X25519 recovery"

print "\n2/6 Decrypt file 1. Touch ID will appear: read the prompt text, then confirm."
t0=$EPOCHREALTIME
$age -d -i "$dir/bio.key" "$dir/c1.age" > "$dir/out1.txt" 2>"$dir/err"
note "decrypt1 exit=$? seconds=$(( EPOCHREALTIME - t0 )) match=$(cmp -s "$dir/out1.txt" "$dir/plain1.txt" && echo yes || echo no) stderr=$(head -c 200 "$dir/err")"
ask "Genauer Text der Touch-ID-Abfrage (abtippen):"
ask "Zeigte die Abfrage etwas über die Datei oder den Inhalt? (ja/nein)"

print "\n3/6 Batch: files 2 and 3 right after each other (S5). Count the Touch ID prompts."
t0=$EPOCHREALTIME
for n in 2 3; do
  $age -d -i "$dir/bio.key" "$dir/c$n.age" > "$dir/out$n.txt" 2>"$dir/err"
  note "decrypt$n exit=$? match=$(cmp -s "$dir/out$n.txt" "$dir/plain$n.txt" && echo yes || echo no)"
done
note "batch seconds=$(( EPOCHREALTIME - t0 ))"
ask "Wie viele Touch-ID-Abfragen kamen für die zwei Dateien? (0/1/2)"

print "\n4/6 Denial: when Touch ID appears, press Cancel."
$age -d -i "$dir/bio.key" "$dir/c1.age" > /dev/null 2>"$dir/err"
note "cancel exit=$? stderr=$(head -c 300 "$dir/err")"

print "\n5/6 Timeout: when Touch ID appears, do nothing for 60 seconds."
t0=$EPOCHREALTIME
$age -d -i "$dir/bio.key" "$dir/c1.age" > /dev/null 2>"$dir/err"
note "timeout exit=$? seconds=$(( EPOCHREALTIME - t0 )) stderr=$(head -c 300 "$dir/err")"

print "\n6/6 Another process of the same user (a background job, not this shell) triggers the prompt."
( $age -d -i "$dir/bio.key" "$dir/c1.age" > "$dir/outbg.txt" 2>"$dir/err" ; print -r -- "bg exit=$?" >> "$log" ) &!
sleep 20
ask "Kam eine Touch-ID-Abfrage aus dem Hintergrundprozess, und unterschied sie sich von der ersten? (Text)"

/opt/homebrew/bin/age -d -i "$dir/recovery.key" "$dir/c2.age" | cmp -s - "$dir/plain2.txt" && note "recovery X25519 decrypt: yes" || note "recovery X25519 decrypt: no"
rm -rf -- "$dir"
note "done; key and test files removed. Result: $log"
