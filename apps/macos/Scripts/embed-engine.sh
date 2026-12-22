#!/bin/bash
# Xcode build phase: copies the darwin `seyali` engine for this build's architectures into
# Seyali Agent.app/Contents/MacOS and signs it with the app's identity, hardened runtime and
# Support/Engine.entitlements. Fails when the engine has not been built.
set -euo pipefail

REPO_ROOT="$(cd "${SRCROOT}/../.." && pwd)"
DEST_DIR="${TARGET_BUILD_DIR}/${EXECUTABLE_FOLDER_PATH}"
DEST="${DEST_DIR}/seyali"
ENTITLEMENTS="${SRCROOT}/Support/Engine.entitlements"

find_engine() {
  local target="$1"
  local candidate
  for candidate in \
    "${SEYALI_ENGINE_DIR:-/nonexistent}/${target}/seyali" \
    "${REPO_ROOT}/dist/seyali/cli/${target}/seyali" \
    "${REPO_ROOT}/vendor/opencode/packages/cli/dist/cli-${target}/bin/seyali" \
    "${REPO_ROOT}/vendor/opencode/packages/cli/dist/${target}/cli-${target}/bin/seyali"; do
    if [ -f "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

slices=()
for arch in ${ARCHS}; do
  case "$arch" in
    arm64) target="darwin-arm64" ;;
    x86_64) target="darwin-x64" ;;
    *) echo "error: Seyali Agent has no engine build for the $arch architecture."; exit 1 ;;
  esac
  if ! path="$(find_engine "$target")"; then
    echo "error: The seyali engine for ${target} is missing. Run \`make cli\` in ${REPO_ROOT} (or \`make cli-all\` for a build with both Apple silicon and Intel), then build again."
    exit 1
  fi
  echo "Using ${path} for ${arch}"
  slices+=("$path")
done

mkdir -p "$DEST_DIR"
rm -f "$DEST"
if [ "${#slices[@]}" -gt 1 ]; then
  lipo -create "${slices[@]}" -output "$DEST"
else
  cp "${slices[0]}" "$DEST"
fi
chmod 755 "$DEST"

IDENTITY="${EXPANDED_CODE_SIGN_IDENTITY:-}"
if [ -z "$IDENTITY" ] || [ "${CODE_SIGNING_ALLOWED:-YES}" = "NO" ]; then
  IDENTITY="-"
fi
TIMESTAMP="--timestamp=none"
if [ "$IDENTITY" != "-" ] && [ "${CONFIGURATION}" = "Release" ]; then
  TIMESTAMP="--timestamp"
fi
codesign --force --options runtime "$TIMESTAMP" --entitlements "$ENTITLEMENTS" --sign "$IDENTITY" "$DEST"
echo "Embedded and signed ${DEST} (${ARCHS})"
