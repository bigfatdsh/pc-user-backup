#!/bin/sh
# One command for any runner (local or CI): tests + contract verifier.
set -eu
cd "$(dirname "$0")/.."
node --test "test/*.test.mjs"
node tools/evaluate.mjs
