# Seyali Agent (ParaFrames): the `seyali` CLI and the Seyali Agent desktop app.
# Read SETUP_SEYALI_AGENT.md first. Every value below can be overridden on the command line:
#   make desktop SEYALI_VERSION=0.2.0 SEYALI_MODEL_HOSTS=ai.internal.paraframes.org
#
# Targets
#   make cli           seyali for this machine            -> dist/seyali/cli/<target>/seyali
#   make cli-all       seyali for macOS, Linux, Windows    -> dist/seyali/cli/<target>/seyali[.exe]
#   make desktop       Seyali Agent installer for this OS  -> apps/desktop/dist-electron/
#   make test          engine and desktop tests for the Seyali changes
#   make unbrand       restore the stock icons the desktop build overwrites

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

SHA256 := $(shell command -v sha256sum >/dev/null 2>&1 && echo sha256sum || echo "shasum -a 256")

ENGINE_ENV := OPENCODE_VERSION=$(SEYALI_VERSION) SEYALI_MODEL_HOSTS='$(SEYALI_MODEL_HOSTS)' SEYALI_GATEWAY_ORIGIN='$(SEYALI_GATEWAY_ORIGIN)'

.PHONY: help engine-deps cli cli-all sidecar brand-assets unbrand desktop-deps desktop test clean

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
SIDECAR_ENV := SEYALI_ENGINE_BINARY=$(abspath $(OUT)/cli/$(TARGET)/seyali$(call exe,$(TARGET))) \
	SEYALI_ENGINE_VERSION=$(SEYALI_VERSION) TARGET=$(call triple,$(TARGET))
STAGED_ENGINE := $(DESKTOP)/resources/sidecars/opencode2$(call exe,$(TARGET))

sidecar: cli
	$(SIDECAR_ENV) node $(DESKTOP)/scripts/prepare-sidecar.mjs

# The installer icons come from the logo; the window icon on Windows and Linux reads resources/icons.
brand-assets:
	@test -f "$(SEYALI_LOGO)" || { echo "Missing $(SEYALI_LOGO): add the ParaFrames logo (1024x1024 PNG)."; exit 1; }
	mkdir -p $(DESKTOP)/branding/seyali
	cp "$(SEYALI_LOGO)" $(DESKTOP)/branding/seyali/icon.png
	cp "$(SEYALI_LOGO)" $(DESKTOP)/resources/icons/icon.png
	cp "$(SEYALI_LOGO)" $(DESKTOP)/resources/icons/linux/512x512.png

unbrand:
	git checkout -- $(DESKTOP)/resources/icons/icon.png $(DESKTOP)/resources/icons/linux/512x512.png

desktop-deps:
	pnpm install --frozen-lockfile

# Build on each OS for its installer: .dmg on macOS, .exe (NSIS) on Windows, .AppImage on Linux.
desktop: desktop-deps brand-assets cli
	cd $(DESKTOP) && $(SIDECAR_ENV) pnpm run package:electron:seyali -c.extraMetadata.version=$(SEYALI_VERSION)
	@# Refuse an installer whose engine is not this build's seyali, such as an upstream OpenCode download.
	@engine="$$($(STAGED_ENGINE) --version)"; [[ "$$engine" == "seyali v$(SEYALI_VERSION)" ]] || \
	  { echo "The packaged engine is '$$engine', not seyali v$(SEYALI_VERSION). Do not ship this build."; exit 1; }
	@echo "Installers are in $(DESKTOP)/dist-electron/ (engine: seyali v$(SEYALI_VERSION))"

test:
	cd $(ENGINE)/packages/core && bun test test/config
	cd $(ENGINE)/packages/core && bun run typecheck
	cd $(ENGINE)/packages/cli && bun run typecheck
	node --test $(DESKTOP)/electron/desktop-distribution.test.mjs $(DESKTOP)/electron/cli-install.test.mjs

clean:
	rm -rf $(OUT) $(CLI_DIST) $(DESKTOP)/branding/seyali
