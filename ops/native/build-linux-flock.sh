#!/bin/sh
# Build the zero-dependency Linux flock(2) N-API addon into build/native/flock-linux.node.
# Safe no-op on macOS (which uses native open(2) O_EXLOCK directly).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OS=$(uname -s)
if [ "$OS" != "Linux" ]; then
  echo "build-linux-flock: skipping on $OS (macOS uses native O_EXLOCK)"
  exit 0
fi

NODE_BIN=$(command -v node)
NODE_PREFIX=$(cd "$(dirname "$NODE_BIN")/.." && pwd)
NODE_INCLUDE=""
for candidate in \
  "$NODE_PREFIX/include/node" \
  "/usr/local/include/node" \
  "/usr/include/node" \
  "/usr/include/nodejs/src"; do
  if [ -f "$candidate/node_api.h" ]; then
    NODE_INCLUDE="$candidate"
    break
  fi
done

if [ -z "$NODE_INCLUDE" ]; then
  echo "build-linux-flock: could not locate node_api.h (install Node headers or build inside node:26-bookworm)" >&2
  exit 1
fi

CC_BIN="${CC:-cc}"
if ! command -v "$CC_BIN" >/dev/null 2>&1; then
  echo "build-linux-flock: C compiler '$CC_BIN' not found" >&2
  exit 1
fi

OUT_DIR="$ROOT/build/native"
mkdir -p "$OUT_DIR"
"$CC_BIN" -O2 -Wall -Wextra -fPIC -shared \
  -I"$NODE_INCLUDE" \
  -o "$OUT_DIR/flock-linux.node" \
  "$ROOT/src/native/flock-linux.c"
echo "build-linux-flock: built $OUT_DIR/flock-linux.node"
