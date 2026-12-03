#!/usr/bin/env bash
# Checks the npm package the way a user without a checkout gets it (docs/releasing.md): the tarball holds only
# dist/ and the metadata, it installs into an empty prefix as `npm install -g` does, without devDependencies, and the
# CLI and both runners start with their help text and exit 0.
# Usage: check-package.sh <groundnote-X.Y.Z.tgz> (from `pnpm pack`)
set -euo pipefail

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  echo "usage: check-package.sh <tarball>" >&2
  exit 2
fi
tarball="$1"

# npm puts every path under package/; package.json, README*, LICENSE and NOTICE are the metadata.
unexpected="$(tar -tzf "$tarball" | grep -Ev '^package/(dist/.+|package\.json|README(\.[a-z]+)?\.md|LICENSE|NOTICE)$' || true)"
if [ -n "$unexpected" ]; then
  echo "::error::the package holds more than dist/ and its metadata:" >&2
  printf '%s\n' "$unexpected" >&2
  exit 1
fi
for required in package/dist/ops/cli.js package/dist/extraction/external-main.js package/dist/extraction/judge-external-main.js package/NOTICE; do
  if ! tar -tzf "$tarball" "$required" >/dev/null 2>&1; then
    echo "::error::the package lacks $required" >&2
    exit 1
  fi
done

# Installing runs the lifecycle scripts of the dependencies, as on a user's machine; with --ignore-scripts the check
# would start a package no user gets. Those scripts can rewrite files and job outputs, so this script runs only after
# the tarball's sha256 is fixed and only in a job without id-token and without a publish token.
# A fresh prefix, never the user's global one; an install from a tarball never brings devDependencies, so a runner
# that loads one fails to start below.
prefix="$(mktemp -d)"
npm install --global --prefix "$prefix" --no-audit --no-fund "$tarball"

# The runners get a configured environment: --help must win over it and never start a run against the server.
for bin in groundnote-runner groundnote-judge-runner; do
  out="$(GROUNDNOTE_URL=http://127.0.0.1:9 GROUNDNOTE_TOKEN=check "$prefix/bin/$bin" --help)"
  case "$out" in
    "usage: "*" $bin <scope> [<scope> …]") echo "$bin --help: ok" ;;
    *)
      echo "::error::$bin --help printed an unexpected text: $out" >&2
      exit 1
      ;;
  esac
done
# The CLI writes its help to stderr; stdout carries only answers.
out="$("$prefix/bin/groundnote" --help 2>&1)"
case "$out" in
  *"details: groundnote help <command>"*) echo "groundnote --help: ok" ;;
  *)
    echo "::error::groundnote --help printed an unexpected text: $out" >&2
    exit 1
    ;;
esac
