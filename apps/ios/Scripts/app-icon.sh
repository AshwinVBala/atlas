#!/bin/bash
# Xcode build phase: fills the AppIcon and Logo asset catalog entries from branding/paraframes-logo.png (a
# 1024x1024 PNG kept out of git) or, without it, from Support/placeholder-icon.png. The generated PNGs are ignored by
# git. The App Store refuses an app icon with transparency, so the icon goes through JPEG once to drop it; the logo
# keeps it.
set -euo pipefail

REPO_ROOT="$(cd "${SRCROOT}/../.." && pwd)"
SOURCE="${REPO_ROOT}/branding/paraframes-logo.png"
if [ ! -f "$SOURCE" ]; then
  SOURCE="${SRCROOT}/Support/placeholder-icon.png"
  echo "warning: ${REPO_ROOT}/branding/paraframes-logo.png not found; using the placeholder app icon."
fi
ASSETS="${SRCROOT}/SeyaliMobile/Assets.xcassets"
ICON="${ASSETS}/AppIcon.appiconset/icon-1024.png"
LOGO="${ASSETS}/Logo.imageset/logo.png"
STAMP="${ASSETS}/AppIcon.appiconset/.source"
SIGNATURE="$(shasum -a 256 "$SOURCE" | cut -d' ' -f1)"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$SIGNATURE" ] && [ -f "$ICON" ] && [ -f "$LOGO" ]; then
  exit 0
fi
FLAT="${TMPDIR:-/tmp}/seyali-mobile-icon-$$.jpg"
sips -s format jpeg -s formatOptions 100 -z 1024 1024 "$SOURCE" --out "$FLAT" >/dev/null
sips -s format png "$FLAT" --out "$ICON" >/dev/null
rm -f "$FLAT"
sips -s format png -z 256 256 "$SOURCE" --out "$LOGO" >/dev/null
echo "$SIGNATURE" > "$STAMP"
