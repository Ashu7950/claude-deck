#!/bin/bash
# Stage helper for build-windows-local.sh: <commit> <dir> -> a clean copy of the repo at <commit>, checked out the
# way a Windows runner does (CRLF line endings), with node_modules hard-linked and
# node-pty laid out as its Windows install leaves it.
set -e
C=$1; ST=$2; REPO=$(cd "$(dirname "$0")/.." && pwd)
rm -rf "$ST"; mkdir -p "$ST"
git -C "$REPO" -c core.autocrlf=true archive "$C" | tar -x -C "$ST"
cp -al "$REPO/node_modules" "$ST/node_modules"
cd "$ST/node_modules/node-pty"
rm -rf build node-addon-api
mkdir -p build/Release/conpty
cp third_party/conpty/*/win10-x64/* build/Release/conpty/
# Windows has no executable bit; asar records it on Linux. Clear it on everything that
# ships (production dependencies + the repo's own files). Copy before chmod so the
# hard-linked originals in the real node_modules keep their permissions.
cd "$ST"
deps=$(cd "$REPO" && npm ls --omit=dev --all --parseable 2>/dev/null | sed "s|^$REPO/||" | grep '^node_modules/')
for f in $( { find . -path ./node_modules -prune -o -type f -perm -u+x -print; for d in $deps; do find "$d" -type f -perm -u+x; done; } ); do
  cp --preserve=timestamps "$f" "$f.tmp" && mv -f "$f.tmp" "$f" && chmod a-x "$f"
done
echo "staged $C -> $ST ($(grep '"version"' "$ST/package.json" | tr -d ' ,'))"
