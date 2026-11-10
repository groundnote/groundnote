#!/bin/zsh
# Spike S5 follow-up on the MacBook: is a Touch ID approval reused across age processes, for how long,
# and per key or for every key? About 6 minutes. Touch the sensor WHENEVER a Touch ID prompt appears;
# there is nothing to type until the last question. A decrypt that takes under 1.5 s ran without a prompt.
# Invented test values only; keys and files are removed at the end.
set -u
zmodload zsh/datetime
dir="$HOME/.groundnote-spike/reuse"
log="$HOME/.groundnote-spike/touchid-reuse-result.txt"
age=/opt/homebrew/bin/age
plugin=/opt/homebrew/bin/age-plugin-se
umask 077
rm -rf -- "$dir"
mkdir -p "$dir"
: > "$log"
note() { print -r -- "$*" | tee -a "$log"; }

for k in a b; do
  $plugin keygen --access-control=current-biometry --recipient-type=tag -o "$dir/$k.key" >/dev/null 2>&1
  $age -r "$($plugin recipients -i "$dir/$k.key" --recipient-type=tag)" -o "$dir/$k.age" <<< "Erfundener Wert $k"
done

run() { # $1 label, $2 key
  local t0=$EPOCHREALTIME
  $age -d -i "$dir/$2.key" "$dir/$2.age" > /dev/null 2>&1
  local code=$? s=$(( EPOCHREALTIME - t0 ))
  note "$1 key=$2 exit=$code seconds=$(printf %.2f $s) prompt=$( (( s > 1.5 )) && echo yes || echo no)"
}

note "reuse $(date -u +%Y-%m-%dT%H:%M:%SZ) macOS $(sw_vers -productVersion)"
print "\nTouch the sensor whenever a prompt appears.\n"
run "start" a
for gap in 0 3 10 30 60 120; do
  sleep $gap
  run "after ${gap}s" a
done
run "start again" a
run "other key b right after" b
sleep 3
run "key a 3s after b" a

print -n "\nIst am MacBook „Mit Apple Watch Apps entsperren“ an? (ja/nein) "
read -r watch
note "apple watch approve: $watch"
rm -rf -- "$dir"
note "done. Result: $log"
