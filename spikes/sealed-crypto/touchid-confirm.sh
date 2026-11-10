#!/bin/zsh
# S5 confirmation on the MacBook, about 2 minutes: four decryptions of one Touch ID key, each followed by
# "did a window appear?". Keep the finger OFF the sensor until a window is visible, then touch.
# Records exit code, duration and the error text of a failure (invented values only).
set -u
zmodload zsh/datetime
dir="$HOME/.groundnote-spike/confirm"
log="$HOME/.groundnote-spike/touchid-confirm-result.txt"
age=/opt/homebrew/bin/age
plugin=/opt/homebrew/bin/age-plugin-se
umask 077
rm -rf -- "$dir"
mkdir -p "$dir"
: > "$log"
note() { print -r -- "$*" | tee -a "$log"; }
$plugin keygen --access-control=current-biometry --recipient-type=tag -o "$dir/k.key" >/dev/null 2>&1
$age -r "$($plugin recipients -i "$dir/k.key" --recipient-type=tag)" -o "$dir/k.age" <<< "Erfundener Wert"
note "confirm $(date -u +%Y-%m-%dT%H:%M:%SZ) macOS $(sw_vers -productVersion)"
for gap in 0 5 30 60; do
  sleep $gap
  print "\nNächste Entschlüsselung (Abstand ${gap}s). Finger weg vom Sensor, erst bei sichtbarem Fenster auflegen."
  t0=$EPOCHREALTIME
  $age -d -i "$dir/k.key" "$dir/k.age" > /dev/null 2>"$dir/err"
  code=$?
  s=$(printf %.2f $(( EPOCHREALTIME - t0 )))
  print -n "Kam ein Touch-ID-Fenster? (j/n) "
  read -r seen
  note "gap=${gap}s exit=$code seconds=$s window=$seen stderr=$(tr '\n' ' ' < "$dir/err" | head -c 300)"
done
rm -rf -- "$dir"
note "done. Result: $log"
