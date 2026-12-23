#!/usr/bin/env bash
# Installs semgrep, gitleaks and osv-scanner into the cloud sandbox toolbox, with offline rules and vulnerability
# databases, so the security-scan skill runs without the network. Run it through:
#   seyali-admin sandbox prepare --hook apps/seyali-admin/sandbox/hooks/security-scanners.sh
# Scanners and rules are pinned and checked against the sha256 sums below and in semgrep-requirements.txt. The OSV
# databases change daily and are checked against the checksum their server sends. Scans never download anything.
set -euo pipefail

SEMGREP_VERSION=1.190.0
GITLEAKS_VERSION=8.30.1
OSV_SCANNER_VERSION=2.8.1
RULES_COMMIT=bcee624f7732fd29d7fea9a3256a4aa9d3a9bbe3
RULES_SHA256=608db49226f57d2dc3ac0cf31ddfe1f1c7f45a2f42cf109388d8c8a6d6466ac4
GITLEAKS_SHA256_linux_x64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
GITLEAKS_SHA256_linux_arm64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
OSV_SCANNER_SHA256_linux_x64=57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f
OSV_SCANNER_SHA256_linux_arm64=883a9bd165b837e92a745ec87d7a307d663420009f553d1a78415a399a7d63fc
OSV_ECOSYSTEMS="${SEYALI_OSV_ECOSYSTEMS:-PyPI npm Go Maven crates.io RubyGems Packagist NuGet Pub Hex}"
RULE_LANGUAGES="python javascript typescript go java swift ruby php c generic/secrets dockerfile terraform yaml/github-actions"
SEMGREP_REQUIREMENTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/semgrep-requirements.txt"

log() { printf 'security-scanners: %s\n' "$*"; }
die() { printf 'security-scanners: %s\n' "$*" >&2; exit 1; }

fetch() {
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 \
    --connect-timeout 30 --max-time 3600 "${@:3}" -o "$2" "$1"
}

verify() {
  local actual
  actual="$(sha256sum "$1" | cut -d ' ' -f 1)"
  [ "$actual" = "$2" ] || die "$(basename "$1") has sha256 $actual, expected $2. Nothing was installed from it."
}

listed_sum() {
  awk -v name="$2" '$2 == name || $2 == "*" name { print $1 }' "$1"
}

pinned() {
  local name="$1"
  [ -n "${!name:-}" ] || die "No pinned value $name."
  printf '%s' "${!name}"
}

# fetch_release gitleaks|osv-scanner <os> <arch> <work> <destination file>
fetch_release() {
  local tool="$1" os="$2" arch="$3" work="$4" dest="$5"
  local sha asset sums base
  case "$tool" in
    gitleaks)
      sha="$(pinned "GITLEAKS_SHA256_${os}_${arch}")"
      asset="gitleaks_${GITLEAKS_VERSION}_${os}_${arch}.tar.gz"
      sums="gitleaks_${GITLEAKS_VERSION}_checksums.txt"
      base="https://github.com/gitleaks/gitleaks/releases/download/v$GITLEAKS_VERSION" ;;
    osv-scanner)
      sha="$(pinned "OSV_SCANNER_SHA256_${os}_${arch}")"
      asset="osv-scanner_${os}_$([ "$arch" = x64 ] && echo amd64 || echo "$arch")"
      sums="osv-scanner_SHA256SUMS"
      base="https://github.com/google/osv-scanner/releases/download/v$OSV_SCANNER_VERSION" ;;
    *) die "Unknown tool $tool" ;;
  esac
  log "$tool: downloading $asset"
  [ -f "$work/$tool.sums" ] || fetch "$base/$sums" "$work/$tool.sums"
  [ "$(listed_sum "$work/$tool.sums" "$asset")" = "$sha" ] || die "$sums does not list the pinned sha256 for $asset."
  fetch "$base/$asset" "$work/$asset"
  verify "$work/$asset" "$sha"
  mkdir -p "$(dirname "$dest")"
  if [ "$tool" = gitleaks ]; then
    rm -rf "$work/$asset.unpacked"
    mkdir "$work/$asset.unpacked"
    tar -xzf "$work/$asset" -C "$work/$asset.unpacked" --no-same-owner gitleaks
    install -m 0755 "$work/$asset.unpacked/gitleaks" "$dest"
  else
    install -m 0755 "$work/$asset" "$dest"
  fi
}

# fetch_rules <work> <destination folder>: the Semgrep Rules security subset, with their licence.
fetch_rules() {
  local work="$1" dest="$2"
  log "Semgrep Rules: downloading semgrep/semgrep-rules at $RULES_COMMIT"
  fetch "https://codeload.github.com/semgrep/semgrep-rules/tar.gz/$RULES_COMMIT" "$work/rules.tar.gz"
  verify "$work/rules.tar.gz" "$RULES_SHA256"
  rm -rf "$work/rules"
  mkdir "$work/rules"
  tar -xzf "$work/rules.tar.gz" -C "$work/rules" --no-same-owner
  local src="$work/rules/semgrep-rules-$RULES_COMMIT"
  rm -rf "$dest"
  mkdir -p "$dest"
  local dir file
  for dir in $RULE_LANGUAGES; do
    [ -d "$src/$dir" ] || continue
    if [ "$dir" = swift ]; then
      find "$src/$dir" -type f \( -name '*.yaml' -o -name '*.yml' \) ! -name '*.test.*' ! -name '*.fixed.*' -print
    else
      find "$src/$dir" -type f \( -name '*.yaml' -o -name '*.yml' \) -path '*/security/*' ! -name '*.test.*' ! -name '*.fixed.*' -print
    fi
  done | while IFS= read -r file; do
    grep -q '^rules:' "$file" || continue
    mkdir -p "$dest/$(dirname "${file#"$src"/}")"
    cp "$file" "$dest/${file#"$src"/}"
  done
  cp "$src/LICENSE" "$dest/LICENSE"
}

# fetch_osv_databases <work> <destination folder>: today's OSV exports, laid out as osv-scanner reads them offline.
fetch_osv_databases() {
  local work="$1" dest="$2"
  local ecosystem headers expected actual zip
  rm -rf "$dest"
  mkdir -p "$dest/osv-scalibr"
  for ecosystem in $OSV_ECOSYSTEMS; do
    case "$ecosystem" in *[!A-Za-z0-9.]*) die "Ecosystem names are letters, digits and dots: $ecosystem" ;; esac
    log "OSV database for $ecosystem: downloading"
    mkdir -p "$dest/osv-scalibr/$ecosystem"
    headers="$work/osv-$ecosystem.headers"
    zip="$dest/osv-scalibr/$ecosystem/all.zip"
    fetch "https://osv-vulnerabilities.storage.googleapis.com/$ecosystem/all.zip" "$zip" -D "$headers"
    expected="$(tr -d '\r' < "$headers" | sed -n 's/^[Xx]-[Gg]oog-[Hh]ash: *md5=\(.*\)$/\1/p' | tail -n 1)"
    [ -n "$expected" ] || die "The OSV database for $ecosystem came without a checksum header."
    actual="$("$PY" -I -c 'import base64, hashlib, sys
h = hashlib.md5()
with open(sys.argv[1], "rb") as f:
    for block in iter(lambda: f.read(1 << 20), b""):
        h.update(block)
print(base64.b64encode(h.digest()).decode())' "$zip")"
    [ "$actual" = "$expected" ] || die "The OSV database for $ecosystem does not match the checksum the server sent."
    "$PY" -I -m zipfile -t "$zip" >/dev/null || die "The OSV database for $ecosystem is not a valid zip file."
  done
  date -u +%Y-%m-%dT%H:%M:%SZ > "$dest/downloaded-at"
  printf '%s\n' $OSV_ECOSYSTEMS > "$dest/ecosystems"
  chmod -R u=rwX,go=rX "$dest"
}

[ -n "${SEYALI_TOOLBOX:-}" ] || die "SEYALI_TOOLBOX is not set. Run this through seyali-admin sandbox prepare --hook."
[ "$(uname -s)" = Linux ] || die "The toolbox is for Linux hosts."
for tool in curl sha256sum tar find; do command -v "$tool" >/dev/null || die "$tool is needed on the host."; done

tb="$(cd "$SEYALI_TOOLBOX" && pwd)"
PY="$tb/python/bin/python3"
uv="$tb/uv/uv"
bin="$tb/bin"
share="$tb/share"
[ -x "$PY" ] && [ -x "$uv" ] || die "The toolbox has no Python or uv yet. Run seyali-admin sandbox prepare."

case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "No pinned scanner builds for $(uname -m)." ;;
esac

mkdir -p "$bin" "$share"
work="$(mktemp -d "$tb/.security-scanners.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# semgrep_wrapper <wrapper path> <command under the toolbox> <arguments placed before the caller's>
semgrep_wrapper() {
  cat > "$1" <<WRAPPER
#!/bin/sh
set -eu
root="\$(cd "\$(dirname "\$0")/.." && pwd)"
real="\$root/$2"
export SEMGREP_SEND_METRICS=off SEMGREP_ENABLE_VERSION_CHECK=0
unset SEMGREP_RULES SEMGREP_APP_TOKEN SEMGREP_URL SEMGREP_APP_URL
case "\${1:-}" in
  -h | --help | --version) exec "\$real" "\$@" ;;
  scan) shift ;;
  ci | login | logout | publish | install-semgrep-pro | lsp | mcp | show)
    echo "semgrep \$1 talks to semgrep.dev. This semgrep runs offline with local rules only." >&2
    exit 2 ;;
esac
configs=0
prev=""
skip=0
count=\$#
while [ "\$count" -gt 0 ]; do
  arg="\$1"
  shift
  count=\$((count - 1))
  if [ "\$skip" -eq 1 ]; then
    skip=0
    continue
  fi
  case "\$arg" in
    --metrics) skip=1; continue ;;
    --metrics=* | --disable-version-check | --enable-version-check | --experimental) continue ;;
  esac
  value=""
  case "\$prev" in --config | -c | -f) value="\$arg" ;; esac
  case "\$arg" in --config=*) value="\${arg#--config=}" ;; esac
  case "\$prev" in -e | --pattern) configs=\$((configs + 1)) ;; esac
  case "\$arg" in --pattern=*) configs=\$((configs + 1)) ;; esac
  if [ -n "\$value" ]; then
    if [ ! -e "\$value" ]; then
      echo "semgrep: --config \$value is not a local file or folder. This semgrep runs offline with local rules only." >&2
      exit 2
    fi
    configs=\$((configs + 1))
  fi
  prev="\$arg"
  set -- "\$@" "\$arg"
done
if [ "\$configs" -eq 0 ]; then
  echo "semgrep: pass --config with a local rules file or folder, such as \$root/share/semgrep-rules/registry, or a pattern with -e." >&2
  exit 2
fi
exec "\$real" scan $3 --metrics=off --disable-version-check "\$@"
WRAPPER
  chmod 0755 "$1"
}

install_semgrep() {
  local venv="$tb/semgrep/venv"
  local current=""
  if [ -x "$venv/bin/python" ]; then
    current="$("$venv/bin/python" -I -c 'import importlib.metadata as m; print(m.version("semgrep"))' 2>/dev/null || true)"
  fi
  if [ "$current" = "$SEMGREP_VERSION" ] && [ -x "$venv/bin/semgrep" ]; then
    log "semgrep $SEMGREP_VERSION is already installed"
  else
    log "semgrep $SEMGREP_VERSION: installing from PyPI, every file checked against semgrep-requirements.txt"
    mkdir -p "$tb/semgrep"
    rm -rf "$tb/semgrep/venv.new"
    local env=(env UV_CACHE_DIR="$work/uv-cache" UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never)
    "${env[@]}" "$uv" venv --quiet --relocatable --python "$PY" "$tb/semgrep/venv.new"
    "${env[@]}" "$uv" pip install --quiet --python "$tb/semgrep/venv.new/bin/python" --require-hashes --no-deps \
      -r "$SEMGREP_REQUIREMENTS"
    rm -rf "$venv"
    mv "$tb/semgrep/venv.new" "$venv"
  fi
  local core
  core="$(find "$venv/lib" -path '*/site-packages/semgrep/bin/semgrep-core' -type f | head -n 1)"
  [ -n "$core" ] || die "The semgrep install has no semgrep-core."
  ln -sfn "${core#"$tb/semgrep/"}" "$tb/semgrep/osemgrep"
  semgrep_wrapper "$bin/semgrep" "semgrep/venv/bin/semgrep" ""
  semgrep_wrapper "$bin/osemgrep" "semgrep/osemgrep" "--experimental"
}

install_rules() {
  local dest="$share/semgrep-rules/registry"
  if [ "${SEYALI_SEMGREP_RULES_LICENSE:-}" != accept ]; then
    if [ -d "$dest" ]; then
      log "Semgrep Rules: keeping the copy already in the toolbox"
    else
      log "Semgrep Rules: not downloaded. They are under the Semgrep Rules License v1.0, which allows internal business use only."
      log "  Set SEYALI_SEMGREP_RULES_LICENSE=accept to accept it and download them. The skill's own rules run either way."
    fi
    return
  fi
  if [ -f "$share/semgrep-rules/registry.commit" ] && [ "$(cat "$share/semgrep-rules/registry.commit")" = "$RULES_COMMIT" ] && [ -d "$dest" ]; then
    log "Semgrep Rules at $RULES_COMMIT are already installed"
    return
  fi
  fetch_rules "$work" "$work/registry"
  rm -rf "$dest"
  mkdir -p "$share/semgrep-rules"
  mv "$work/registry" "$dest"
  printf '%s\n' "$RULES_COMMIT" > "$share/semgrep-rules/registry.commit"
}

install_release() {
  local name="$1" version="$2"
  local sha
  sha="$(pinned "$([ "$name" = gitleaks ] && echo GITLEAKS || echo OSV_SCANNER)_SHA256_linux_$arch")"
  local dir="$tb/$name/$version"
  if [ -x "$dir/$name" ] && [ "$(cat "$dir/.sha256" 2>/dev/null)" = "$sha" ]; then
    log "$name $version is already installed"
  else
    rm -rf "$dir.new"
    fetch_release "$name" linux "$arch" "$work" "$dir.new/$name"
    printf '%s\n' "$sha" > "$dir.new/.sha256"
    rm -rf "$dir"
    mv "$dir.new" "$dir"
  fi
  local old
  for old in "$tb/$name"/*; do
    [ "$old" = "$dir" ] || rm -rf "$old"
  done
}

install_gitleaks() {
  install_release gitleaks "$GITLEAKS_VERSION"
  ln -sfn "../gitleaks/$GITLEAKS_VERSION/gitleaks" "$bin/gitleaks"
}

install_osv_scanner() {
  install_release osv-scanner "$OSV_SCANNER_VERSION"
  cat > "$bin/osv-scanner" <<WRAPPER
#!/bin/sh
set -eu
root="\$(cd "\$(dirname "\$0")/.." && pwd)"
real="\$root/osv-scanner/$OSV_SCANNER_VERSION/osv-scanner"
export OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY="\$root/share/osv-scanner"
case "\${1:-}" in
  -h | --help | help | -v | --version) exec "\$real" "\$@" ;;
  scan)
    shift
    case "\${1:-}" in
      source) shift ;;
      image) echo "osv-scanner scan image is not offered offline." >&2; exit 2 ;;
    esac ;;
  fix | update) echo "osv-scanner \$1 needs the network. This osv-scanner runs offline only." >&2; exit 2 ;;
esac
for arg in "\$@"; do
  case "\$arg" in
    --download-offline-databases* | --serve* | --data-source*)
      echo "osv-scanner: \$arg needs the network. This osv-scanner runs offline with the toolbox databases." >&2
      exit 2 ;;
  esac
done
exec "\$real" scan source --offline --offline-vulnerabilities "\$@"
WRAPPER
  chmod 0755 "$bin/osv-scanner"
}

install_osv_databases() {
  local dest="$share/osv-scanner"
  fetch_osv_databases "$work" "$work/osv-scanner"
  rm -rf "$dest.old"
  if [ -d "$dest" ]; then mv "$dest" "$dest.old"; fi
  mv "$work/osv-scanner" "$dest"
  rm -rf "$dest.old"
}

install_semgrep
install_rules
install_gitleaks
install_osv_scanner
install_osv_databases

rules="not downloaded"
if [ -d "$share/semgrep-rules/registry" ]; then
  rules="$(find "$share/semgrep-rules/registry" -type f \( -name '*.yaml' -o -name '*.yml' \) | wc -l | tr -d ' ') files at $(cat "$share/semgrep-rules/registry.commit")"
fi
log "installed:"
log "  semgrep $("$bin/semgrep" --version), also as osemgrep"
log "  Semgrep Rules: $rules"
log "  gitleaks $("$bin/gitleaks" version)"
log "  $("$bin/osv-scanner" --version | head -n 1)"
log "  OSV databases from $(cat "$share/osv-scanner/downloaded-at"): $(tr '\n' ' ' < "$share/osv-scanner/ecosystems")"
