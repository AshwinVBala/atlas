import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { brandLogoDataUrl, readBuilderConfigDistribution, rendererDistributionInfo } from "./desktop-brand-config.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the Seyali builder config resolves to the branded enterprise distribution", () => {
  const distribution = readBuilderConfigDistribution(path.join(desktopRoot, "electron-builder.seyali.yml"));
  assert.equal(distribution.flavor, "enterprise");
  assert.equal(distribution.branded, true);
  assert.equal(distribution.appName, "Seyali Agent");
  assert.equal(distribution.controlPlaneName, "Seyali Admin Console");
  assert.equal(distribution.logo, "branding/seyali/icon.png");
});

test("the stock builder config stays unbranded OpenWork", () => {
  const distribution = readBuilderConfigDistribution(path.join(desktopRoot, "electron-builder.yml"));
  assert.equal(distribution.appName, "OpenWork");
  assert.equal(distribution.branded, false);
});

test("the renderer gets the logo as a data URL and never a file outside the app", () => {
  const root = mkdtempSync(path.join(tmpdir(), "brand-logo-"));
  mkdirSync(path.join(root, "branding"));
  writeFileSync(path.join(root, "branding", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(brandLogoDataUrl(root, "branding/logo.png"), "data:image/png;base64,iVBORw==");
  assert.equal(brandLogoDataUrl(root, "branding/missing.png"), null);
  assert.equal(brandLogoDataUrl(root, "../outside.png"), null);
  assert.equal(brandLogoDataUrl(root, null), null);
  const info = rendererDistributionInfo({ appName: "Seyali Agent", logo: "branding/logo.png" }, root);
  assert.equal(info.logoUrl, "data:image/png;base64,iVBORw==");
  assert.equal("logo" in info, false);
});
