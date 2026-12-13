#!/usr/bin/env bash
# PNG assets are stored as base64 text in this repository (the upload path
# used to publish them does not carry binary files). Restore exact bytes.
set -euo pipefail
cd "$(dirname "$0")/.."
for f in assets/*.png.b64; do
  base64 -d "$f" > "${f%.b64}"
done
echo "Restored $(ls assets/*.png | wc -l) PNG assets."
