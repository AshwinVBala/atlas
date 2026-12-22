import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createLinuxDesktopIntegration, OPENWORK_DESKTOP_ID } from "./linux-desktop-integration.mjs";

function setup(iconFile) {
  const root = mkdtempSync(path.join(tmpdir(), "linux-integration-"));
  const resourcesPath = path.join(root, "resources");
  mkdirSync(path.join(resourcesPath, "icons", "linux"), { recursive: true });
  for (const size of [16, 24, 32, 48, 64, 96, 128, 256, 512]) {
    writeFileSync(path.join(resourcesPath, "icons", "linux", `${size}x${size}.png`), `openwork-${size}`);
  }
  const brandIcon = path.join(root, "brand.png");
  writeFileSync(brandIcon, "brand");
  let handler = null;
  const integration = createLinuxDesktopIntegration({
    app: { isPackaged: true, getVersion: () => "1.0.0" },
    dialog: {},
    appName: "Seyali Agent",
    distribution: "enterprise",
    env: { APPIMAGE: path.join(root, "app.AppImage"), XDG_DATA_HOME: path.join(root, "data"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_DIRS: path.join(root, "none") },
    platform: "linux",
    homeDir: root,
    resourcesPath,
    iconFile: iconFile === "brand" ? brandIcon : null,
    runCommand: async (command, args) => {
      if (command === "xdg-mime" && args[0] === "default") handler = args[1];
      return { ok: true, stdout: command === "xdg-mime" && args[0] === "query" ? handler ?? "" : "", stderr: "" };
    },
  });
  return integration;
}

test("a branded AppImage installs its logo as the launcher icon at every size", async () => {
  const integration = setup("brand");
  const result = await integration.install();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.status.handlerDesktopId, OPENWORK_DESKTOP_ID);
  for (const iconPath of Object.values(integration.paths.iconPaths)) assert.equal(readFileSync(iconPath, "utf8"), "brand");
});

test("OpenWork's AppImage installs its own sized icons", async () => {
  const integration = setup(null);
  const result = await integration.install();
  assert.equal(result.ok, true, result.error);
  for (const [size, iconPath] of Object.entries(integration.paths.iconPaths)) assert.equal(readFileSync(iconPath, "utf8"), `openwork-${size}`);
});
