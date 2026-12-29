#!/usr/bin/env bash
# Rebuild engine/leaklens.js from a LeakLens commit.
# Usage: scripts/update-engine.sh <commit-sha>
set -euo pipefail

REPO="https://github.com/0xfirewalldev/leaklens.git"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SHA="${1:-}"

if [ -z "$SHA" ]; then
  echo "Usage: scripts/update-engine.sh <commit-sha>" >&2
  echo "Current pin: $(cat "$ROOT/engine/LEAKLENS_COMMIT")" >&2
  exit 2
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

git init -q "$tmp"
git -C "$tmp" remote add origin "$REPO"
git -C "$tmp" fetch -q --depth 1 origin "$SHA"
git -C "$tmp" checkout -q FETCH_HEAD
cd "$tmp"
npm install --no-audit --no-fund --silent
npm run build:cli --silent
cp "$tmp/dist-cli/leaklens.js" "$ROOT/engine/leaklens.js"
printf '%s\n' "$SHA" > "$ROOT/engine/LEAKLENS_COMMIT"

echo "Engine updated to $SHA."
echo "Run npm test, then commit engine/leaklens.js and engine/LEAKLENS_COMMIT."
