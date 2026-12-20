#!/usr/bin/env bash
# Fail if the GitHub Pages entry file and the downloadable copy drift apart.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
a="$root/index.html"
b="$root/spectre-stage-designer.html"
if [[ ! -f "$a" || ! -f "$b" ]]; then
  echo "Missing index.html or spectre-stage-designer.html" >&2
  exit 1
fi
if ! cmp -s "$a" "$b"; then
  echo "index.html and spectre-stage-designer.html are not byte-for-byte identical." >&2
  cmp "$a" "$b" >&2 || true
  exit 1
fi
echo "index.html and spectre-stage-designer.html are identical."
