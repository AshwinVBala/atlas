# Atlas Agent (ParaFrames): the `atlas` CLI and the Atlas Agent desktop app.
# Read SETUP_ATLAS_AGENT.md first. Every value below can be overridden on the command line:
#   make desktop ATLAS_VERSION=0.2.0 ATLAS_MODEL_HOSTS=ai.paraframes.org
#
# Targets
#   make cli           atlas for this machine            -> dist/atlas/cli/<target>/atlas
#   make cli-all       atlas for macOS, Linux, Windows    -> dist/atlas/cli/<target>/atlas[.exe]
#   make desktop       Atlas Agent installer for this OS  -> apps/desktop/dist-electron/
#   make test          engine and desktop tests for the Atlas changes
#   make unbrand       restore the stock icons the desktop build overwrites

SHELL := bash
.SHELLFLAGS := -eu -o pipefail -c

# Version stamped into both binaries. A release needs a real version; 0.0.0-* builds are previews.
ATLAS_VERSION        ?= 0.1.0
# The only hosts atlas will send prompts or code to (models, remote MCP servers, telemetry). Comma-separated;
# `*.example.org` matches any subdomain. Compiled into the binary; users cannot change it.
ATLAS_MODEL_HOSTS    ?= ai.paraframes.org,*.paraframes.org
# The ParaFrames gateway: the one integration `atlas auth login` may connect to.
ATLAS_GATEWAY_ORIGIN ?= https://ai.paraframes.org
# 1024x1024 PNG, square, transparent background.
ATLAS_LOGO           ?= branding/paraframes-logo.png

ENGINE   := vendor/opencode
CLI_DIST := $(ENGINE)/packages/cli/dist
OUT      := dist/atlas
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

ENGINE_ENV := OPENCODE_VERSION=$(ATLAS_VERSION) ATLAS_MODEL_HOSTS='$(ATLAS_MODEL_HOSTS)' ATLAS_GATEWAY_ORIGIN='$(ATLAS_GATEWAY_ORIGIN)'

.PHONY: help engine-deps cli cli-all sidecar brand-assets unbrand desktop-deps desktop test clean

help:
	@sed -n '1,13p' Makefile

engine-deps:
	cd $(ENGINE) && bun install --frozen-lockfile

# One target. Builds the engine's bundled web UI too; pass ENGINE_FLAGS=--skip-web-ui for a terminal-only build.
cli: engine-deps
	cd $(ENGINE)/packages/cli && $(ENGINE_ENV) OPENCODE_TARGET=$(TARGET) bun run script/build.ts $(ENGINE_FLAGS)
	mkdir -p $(OUT)/cli/$(TARGET)
	cp $(CLI_DIST)/cli-$(TARGET)/bin/atlas$(call exe,$(TARGET)) $(OUT)/cli/$(TARGET)/
	@echo "Built $(OUT)/cli/$(TARGET)/atlas$(call exe,$(TARGET)) ($(ATLAS_VERSION))"

# Bun cross-compiles, so one machine builds every platform's CLI.
cli-all: engine-deps
	for target in $(ALL_TARGETS); do \
	  (cd $(ENGINE)/packages/cli && $(ENGINE_ENV) OPENCODE_TARGET=$$target bun run script/build.ts --outdir=dist/$$target $(ENGINE_FLAGS)); \
	  ext=; [[ $$target == windows-* ]] && ext=.exe; \
	  mkdir -p $(OUT)/cli/$$target; \
	  cp $(CLI_DIST)/$$target/cli-$$target/bin/atlas$$ext $(OUT)/cli/$$target/; \
	done
	cd $(OUT)/cli && find . -type f -name 'atlas*' | sort | xargs $(SHA256) > SHA256SUMS
	@echo "Built every CLI in $(OUT)/cli (checksums in SHA256SUMS)"

# Puts this platform's atlas in the desktop app as its engine, in place of the upstream OpenCode v2 download.
# build:electron prepares the sidecars again, so every desktop step that may run it carries these.
SIDECAR_ENV := ATLAS_ENGINE_BINARY=$(abspath $(OUT)/cli/$(TARGET)/atlas$(call exe,$(TARGET))) \
	ATLAS_ENGINE_VERSION=$(ATLAS_VERSION) TARGET=$(call triple,$(TARGET))
STAGED_ENGINE := $(DESKTOP)/resources/sidecars/opencode2$(call exe,$(TARGET))

sidecar: cli
	$(SIDECAR_ENV) node $(DESKTOP)/scripts/prepare-sidecar.mjs

# The installer icons come from the logo; the window icon on Windows and Linux reads resources/icons.
brand-assets:
	@test -f "$(ATLAS_LOGO)" || { echo "Missing $(ATLAS_LOGO): add the ParaFrames logo (1024x1024 PNG)."; exit 1; }
	mkdir -p $(DESKTOP)/branding/atlas
	cp "$(ATLAS_LOGO)" $(DESKTOP)/branding/atlas/icon.png
	cp "$(ATLAS_LOGO)" $(DESKTOP)/resources/icons/icon.png
	cp "$(ATLAS_LOGO)" $(DESKTOP)/resources/icons/linux/512x512.png

unbrand:
	git checkout -- $(DESKTOP)/resources/icons/icon.png $(DESKTOP)/resources/icons/linux/512x512.png

desktop-deps:
	pnpm install --frozen-lockfile

# Build on each OS for its installer: .dmg on macOS, .exe (NSIS) on Windows, .AppImage on Linux.
desktop: desktop-deps brand-assets cli
	cd $(DESKTOP) && $(SIDECAR_ENV) pnpm run package:electron:atlas -c.extraMetadata.version=$(ATLAS_VERSION)
	@# Refuse an installer whose engine is not this build's atlas, such as an upstream OpenCode download.
	@engine="$$($(STAGED_ENGINE) --version)"; [[ "$$engine" == "atlas v$(ATLAS_VERSION)" ]] || \
	  { echo "The packaged engine is '$$engine', not atlas v$(ATLAS_VERSION). Do not ship this build."; exit 1; }
	@echo "Installers are in $(DESKTOP)/dist-electron/ (engine: atlas v$(ATLAS_VERSION))"

test:
	cd $(ENGINE)/packages/core && bun test test/config
	cd $(ENGINE)/packages/core && bun run typecheck
	cd $(ENGINE)/packages/cli && bun run typecheck
	node --test $(DESKTOP)/electron/desktop-distribution.test.mjs $(DESKTOP)/electron/cli-install.test.mjs

clean:
	rm -rf $(OUT) $(CLI_DIST) $(DESKTOP)/branding/atlas
