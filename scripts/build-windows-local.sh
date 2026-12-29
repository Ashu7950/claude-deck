#!/bin/bash
# Build the Windows installer + portable exe on Linux, matching the GitHub Actions
# build (verified byte-for-byte on every installed file against CI's 0.2.2).
#   scripts/build-windows-local.sh [commit]   (default: HEAD; commit first!)
# Output: dist-windows/SessionLookout-{Setup,Portable}-<version>.exe
# How it matches CI: a clean copy of the commit checked out like a Windows runner
# (CRLF, no executable bits), node-pty laid out as its Windows install leaves it,
# electron-builder's own pure-JS uninstaller writer instead of Wine (Ubuntu 20.04's
# glibc is too old for electron-builder's bundled Wine).
set -e
REPO=$(cd "$(dirname "$0")/.." && pwd)
COMMIT=${1:-HEAD}
STAGE=$(mktemp -d "${TMPDIR:-/tmp}/session-lookout-win.XXXXXX")
trap 'rm -rf "$STAGE"' EXIT
[ -n "$(git -C "$REPO" status --porcelain -- . ':!dist*')" ] && echo "note: uncommitted changes are NOT included (building $COMMIT)"
"$REPO/scripts/stage-windows.sh" "$COMMIT" "$STAGE"
(cd "$STAGE" && nice -n 10 node "$REPO/scripts/build-windows.js" "$STAGE")
mkdir -p "$REPO/dist-windows"
cp "$STAGE"/dist/*.exe "$REPO/dist-windows/"
ls -l "$REPO/dist-windows"
