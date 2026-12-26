#!/bin/bash
# Xcode build phase: fills the AppIcon (light, dark and tinted) and Logo asset catalog entries from the PNGs in
# branding/seyali, made by branding/seyali/render.mjs. The generated PNGs are ignored by git. The App Store refuses
# an app icon with transparency; the rendered icons have none.
set -euo pipefail

REPO_ROOT="$(cd "${SRCROOT}/../.." && pwd)"
BRAND="${REPO_ROOT}/branding/seyali"
ASSETS="${SRCROOT}/SeyaliMobile/Assets.xcassets"
ICONS="${ASSETS}/AppIcon.appiconset"
LOGO="${ASSETS}/Logo.imageset/logo.png"
STAMP="${ICONS}/.source"
SIGNATURE="$(cat "${BRAND}/app-icon-ios.png" "${BRAND}/app-icon-ios-dark.png" "${BRAND}/app-icon-ios-tinted.png" | shasum -a 256 | cut -d' ' -f1)"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$SIGNATURE" ] && [ -f "${ICONS}/icon-1024.png" ] && [ -f "$LOGO" ]; then
  exit 0
fi
cp "${BRAND}/app-icon-ios.png" "${ICONS}/icon-1024.png"
cp "${BRAND}/app-icon-ios-dark.png" "${ICONS}/icon-1024-dark.png"
cp "${BRAND}/app-icon-ios-tinted.png" "${ICONS}/icon-1024-tinted.png"
sips -s format png -z 256 256 "${BRAND}/app-icon-ios.png" --out "$LOGO" >/dev/null
echo "$SIGNATURE" > "$STAMP"
