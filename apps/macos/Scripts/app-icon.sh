#!/bin/bash
# Xcode build phase: fills the AppIcon asset catalog from branding/seyali/app-icon-macos.png, made by
# branding/seyali/render.mjs. The generated PNGs are ignored by git.
set -euo pipefail

REPO_ROOT="$(cd "${SRCROOT}/../.." && pwd)"
SOURCE="${REPO_ROOT}/branding/seyali/app-icon-macos.png"
ICONSET="${SRCROOT}/SeyaliAgent/Assets.xcassets/AppIcon.appiconset"
STAMP="${ICONSET}/.source"
SIGNATURE="$(shasum -a 256 "$SOURCE" | cut -d' ' -f1)"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$SIGNATURE" ] && [ -f "${ICONSET}/icon_512x512@2x.png" ]; then
  exit 0
fi
for size in 16 32 128 256 512; do
  double=$((size * 2))
  sips -s format png -z "$size" "$size" "$SOURCE" --out "${ICONSET}/icon_${size}x${size}.png" >/dev/null
  sips -s format png -z "$double" "$double" "$SOURCE" --out "${ICONSET}/icon_${size}x${size}@2x.png" >/dev/null
done
echo "$SIGNATURE" > "$STAMP"
