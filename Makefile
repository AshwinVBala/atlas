# Seyali Agent (ParaFrames): the `seyali` CLI and the Seyali Agent desktop app for Windows (the Mac app is apps/macos).
# Read SETUP_SEYALI_AGENT.md first. Every value below can be overridden on the command line:
#   make desktop SEYALI_VERSION=0.2.0 SEYALI_MODEL_HOSTS=ai.internal.paraframes.org
#
# Targets
#   make cli           seyali for this machine                     -> dist/seyali/cli/<target>/seyali
#   make cli-all       seyali for macOS, Linux, Windows             -> dist/seyali/cli/<target>/seyali[.exe]
#   make desktop       Windows installers (x64, arm64), on Windows  -> apps/desktop/dist-electron/
#   make test          engine and desktop tests for the Seyali changes

SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c

# Version stamped into both binaries. A release needs a real version; 0.0.0-* builds are previews.
SEYALI_VERSION        ?= 0.1.0
# The only hosts seyali will send prompts or code to (models, remote MCP servers, telemetry). Comma-separated;
# `*.example.org` matches any subdomain. Compiled into the binary; users cannot change it.
SEYALI_MODEL_HOSTS    ?= *.internal.paraframes.org
# The ParaFrames gateway: the one integration `seyali auth login` may connect to.
SEYALI_GATEWAY_ORIGIN ?= https://ai.internal.paraframes.org
# 1024x1024 PNG, square, transparent background.
SEYALI_LOGO           ?= branding/paraframes-logo.png
# Windows CPUs `make desktop` packages. An x64 Windows machine builds both; pnpm installs both CPUs' native modules.
WIN_ARCHS             ?= x64 arm64

ENGINE   := vendor/opencode
CLI_DIST := $(ENGINE)/packages/cli/dist
OUT      := dist/seyali
DESKTOP  := apps/desktop

UNAME_S := $(shell uname -s)
UNAME_M := $(shell uname -m)
ifeq ($(UNAME_S),Darwin)
  HOST_OS := darwin
else ifeq ($(UNAME_S),Linux)
  HOST_OS := linux
else
  HOST_OS := windows
endif
ifneq ($(filter arm64 aarch64,$(UNAME_M)),)
  HOST_ARCH := arm64
else
  HOST_ARCH := x64
endif

# Engine target name (vendor/opencode/packages/cli/script/build.ts) and the desktop's Rust-style triple.
TARGET ?= $(HOST_OS)-$(HOST_ARCH)
ALL_TARGETS := darwin-arm64 darwin-x64 linux-x64 linux-arm64 windows-x64 windows-arm64
triple = $(strip \
  $(if $(filter darwin-arm64,$(1)),aarch64-apple-darwin) \
  $(if $(filter darwin-x64,$(1)),x86_64-apple-darwin) \
  $(if $(filter linux-x64,$(1)),x86_64-unknown-linux-gnu) \
  $(if $(filter linux-arm64,$(1)),aarch64-unknown-linux-gnu) \
  $(if $(filter windows-x64,$(1)),x86_64-pc-windows-msvc) \
  $(if $(filter windows-arm64,$(1)),aarch64-pc-windows-msvc))
exe = $(if $(filter windows-%,$(1)),.exe,)
# Node on Windows needs C:/... paths, not the /c/... paths Git Bash and MSYS make produce.
ifeq ($(HOST_OS),windows)
  native_path = $(shell cygpath -m '$(abspath $(1))' 2>/dev/null || echo '$(abspath $(1))')
else
  native_path = $(abspath $(1))
endif

SHA256 := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo "shasum -a 256")

ENGINE_ENV := OPENCODE_VERSION=$(SEYALI_VERSION) SEYALI_MODEL_HOSTS='$(SEYALI_MODEL_HOSTS)' SEYALI_GATEWAY_ORIGIN='$(SEYALI_GATEWAY_ORIGIN)'

.PHONY: help engine-deps cli cli-all sidecar brand-assets desktop-deps desktop windows-host desktop-installer test clean

help:
	@sed -n '1,13p' Makefile

engine-deps:
	cd $(ENGINE) && bun install --frozen-lockfile

# One target. Builds the engine's bundled web UI too; pass ENGINE_FLAGS=--skip-web-ui for a terminal-only build.
cli: engine-deps
	cd $(ENGINE)/packages/cli && $(ENGINE_ENV) OPENCODE_TARGET=$(TARGET) bun run script/build.ts $(ENGINE_FLAGS)
	mkdir -p $(OUT)/cli/$(TARGET)
	cp $(CLI_DIST)/cli-$(TARGET)/bin/seyali$(call exe,$(TARGET)) $(OUT)/cli/$(TARGET)/
	@echo "Built $(OUT)/cli/$(TARGET)/seyali$(call exe,$(TARGET)) ($(SEYALI_VERSION))"

# Bun cross-compiles, so one machine builds every platform's CLI.
cli-all: engine-deps
	for target in $(ALL_TARGETS); do \
	  (cd $(ENGINE)/packages/cli && $(ENGINE_ENV) OPENCODE_TARGET=$$target bun run script/build.ts --outdir=dist/$$target $(ENGINE_FLAGS)); \
	  ext=; [[ $$target == windows-* ]] && ext=.exe; \
	  mkdir -p $(OUT)/cli/$$target; \
	  cp $(CLI_DIST)/$$target/cli-$$target/bin/seyali$$ext $(OUT)/cli/$$target/; \
	done
	cd $(OUT)/cli && find . -type f -name 'seyali*' | sort | xargs $(SHA256) > SHA256SUMS
	@echo "Built every CLI in $(OUT)/cli (checksums in SHA256SUMS)"

# Puts this platform's seyali in the desktop app as its engine, in place of the upstream OpenCode v2 download.
# build:electron prepares the sidecars again, so every desktop step that may run it carries these.
SIDECAR_ENV := SEYALI_ENGINE_BINARY=$(call native_path,$(OUT)/cli/$(TARGET)/seyali$(call exe,$(TARGET))) \
	SEYALI_ENGINE_VERSION=$(SEYALI_VERSION) TARGET=$(call triple,$(TARGET))

sidecar: cli
	$(SIDECAR_ENV) node $(DESKTOP)/scripts/prepare-sidecar.mjs

# The app reads its logo from branding/: installer, window, taskbar, notification and in-app marks.
brand-assets:
	@test -f "$(SEYALI_LOGO)" || { echo "Missing $(SEYALI_LOGO): add the ParaFrames logo (1024x1024 PNG)."; exit 1; }
	@test "$$(wc -c < "$(SEYALI_LOGO)")" -le 524288 || { echo "$(SEYALI_LOGO) is over 512 KB, so the app would show no logo: export a smaller PNG."; exit 1; }
	@[[ "$$(head -c 4 "$(SEYALI_LOGO)" | tail -c 3)" == PNG ]] || { echo "$(SEYALI_LOGO) is not a PNG file."; exit 1; }
	@# electron-builder makes the Windows .ico from this PNG and refuses one under 256x256.
	@set -- $$(od -An -tu1 -j16 -N8 "$(SEYALI_LOGO)"); \
	  w=$$(( $$1 * 16777216 + $$2 * 65536 + $$3 * 256 + $$4 )); h=$$(( $$5 * 16777216 + $$6 * 65536 + $$7 * 256 + $$8 )); \
	  [[ $$w == $$h && $$w -ge 256 ]] || \
	  { echo "$(SEYALI_LOGO) is $${w}x$${h}: the logo must be square and at least 256x256 (1024x1024 recommended)."; exit 1; }
	mkdir -p $(DESKTOP)/branding/seyali
	cp "$(SEYALI_LOGO)" $(DESKTOP)/branding/seyali/icon.png

desktop-deps:
	pnpm install --frozen-lockfile

# The Windows NSIS installers (.exe), one per CPU in WIN_ARCHS. Run it on Windows, in Git Bash: pnpm installs the
# app's native modules (SQLite, terminal, sandbox) for the OS it runs on, and NSIS runs the installer it builds to
# make the uninstaller. The Mac app is the native app in apps/macos.
desktop: windows-host desktop-deps brand-assets
	for arch in $(WIN_ARCHS); do $(MAKE) --no-print-directory desktop-installer TARGET=windows-$$arch; done
	@echo "Installers are in $(DESKTOP)/dist-electron/ (engine: seyali v$(SEYALI_VERSION))"

windows-host:
	@[[ "$(HOST_OS)" == windows ]] || { echo "make desktop builds the Windows installer and runs on Windows only (Git Bash)."; \
	  echo "This machine is $(HOST_OS): it would package $(HOST_OS) native modules into a Windows app."; exit 1; }

# One installer, for TARGET (windows-x64 or windows-arm64). `make desktop` runs it for each CPU.
WIN_ARCH        = $(patsubst windows-%,%,$(TARGET))
PACKAGED_SIDECARS = $(DESKTOP)/dist-electron/win-$(if $(filter arm64,$(WIN_ARCH)),arm64-,)unpacked/resources/sidecars
desktop-installer: cli
	@[[ "$(TARGET)" == windows-x64 || "$(TARGET)" == windows-arm64 ]] || { echo "TARGET must be windows-x64 or windows-arm64."; exit 1; }
	cd $(DESKTOP) && $(SIDECAR_ENV) pnpm run package:electron:seyali --$(WIN_ARCH) -c.extraMetadata.version=$(SEYALI_VERSION)
	@# Refuse an installer whose engine is not this build's seyali, such as an upstream OpenCode download. The packaged
	@# versions.json records the engine's checksum before signing, which changes the file itself.
	@node -e 'const [file, version, sha256] = process.argv.slice(1); const engine = JSON.parse(require("fs").readFileSync(file, "utf8")).opencode2; if (engine?.version !== version || engine?.sha256 !== sha256) { console.error(file + " does not name this build'"'"'s seyali v" + version + ". Do not ship this build."); process.exit(1); }' \
	  "$(PACKAGED_SIDECARS)/versions.json" "$(SEYALI_VERSION)" "$$($(SHA256) "$(OUT)/cli/$(TARGET)/seyali.exe" | cut -d' ' -f1)"
	@# An x64 machine cannot run the ARM64 engine, so only a matching CPU checks the version it reports.
	@[[ "$(WIN_ARCH)" != "$(HOST_ARCH)" ]] || { engine="$$("$(PACKAGED_SIDECARS)/opencode2.exe" --version)"; [[ "$$engine" == "seyali v$(SEYALI_VERSION)" ]] || \
	  { echo "The packaged engine is '$$engine', not seyali v$(SEYALI_VERSION). Do not ship this build."; exit 1; }; }

test:
	cd $(ENGINE)/packages/core && bun test test/config
	cd $(ENGINE)/packages/core && bun run typecheck
	cd $(ENGINE)/packages/cli && bun run typecheck
	node --test $(DESKTOP)/electron/desktop-distribution.test.mjs $(DESKTOP)/electron/cli-install.test.mjs \
	  $(DESKTOP)/electron/desktop-brand-config.test.mjs $(DESKTOP)/electron/linux-desktop-integration.test.mjs

clean:
	rm -rf $(OUT) $(CLI_DIST) $(DESKTOP)/branding/seyali
