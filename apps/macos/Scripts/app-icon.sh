#!/bin/bash
# Xcode build phase: fills the AppIcon asset catalog from branding/paraframes-logo.png (a 1024x1024 PNG kept
# out of git) or, without it, from Support/placeholder-icon.png. The generated PNGs are ignored by git.
set -euo pipefail

REPO_ROOT="$(cd "${SRCROOT}/../.." && pwd)"
SOURCE="${REPO_ROOT}/branding/paraframes-logo.png"
if [ ! -f "$SOURCE" ]; then
  SOURCE="${SRCROOT}/Support/placeholder-icon.png"
  echo "warning: ${REPO_ROOT}/branding/paraframes-logo.png not found; using the placeholder app icon."
fi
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
