import assert from "node:assert/strict";
import test from "node:test";
import {
  browserNewTabUrl,
  desktopActivationRequired,
  desktopBrand,
  enterpriseActivationComplete,
  ENTERPRISE_DESKTOP_DISTRIBUTION,
  normalizeBrandDeepLink,
  resolveDesktopDistribution,
} from "./desktop-distribution.mjs";

const activatedAt = "2026-01-01T00:00:00.000Z";

for (const denBaseUrl of ["  https://den.example  ", "http://den.example"]) {
  test(`enterprise activation is complete for ${JSON.stringify(denBaseUrl)}`, () => {
    assert.equal(enterpriseActivationComplete({ enterpriseActivation: { activatedAt, denBaseUrl } }), true);
  });
}

for (const denBaseUrl of ["not a url", "javascript:alert(1)", "ftp://x"]) {
  test(`enterprise activation is incomplete for ${JSON.stringify(denBaseUrl)}`, () => {
    assert.equal(enterpriseActivationComplete({ enterpriseActivation: { activatedAt, denBaseUrl } }), false);
  });
}

test("enterprise activation is incomplete without activatedAt", () => {
  assert.equal(enterpriseActivationComplete({
    enterpriseActivation: { denBaseUrl: "https://den.example" },
  }), false);
});

test("enterprise distribution still requires activation when the stored activation is invalid", () => {
  assert.equal(desktopActivationRequired(ENTERPRISE_DESKTOP_DISTRIBUTION, {
    enterpriseActivation: { activatedAt, denBaseUrl: "not a url" },
  }), true);
});

const seyaliBrand = {
  appName: "Seyali Agent",
  appIdentifier: "org.paraframes.seyali-agent",
  protocolScheme: "seyali-agent",
  cliCommand: "seyali",
};

test("an enterprise build takes a valid brand and keeps enterprise behaviour", () => {
  const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: seyaliBrand });
  assert.equal(distribution.flavor, "enterprise");
  assert.equal(distribution.requireSignin, true);
  assert.equal(distribution.requireActivation, true);
  assert.equal(distribution.appName, "Seyali Agent");
  assert.equal(distribution.appIdentifier, "org.paraframes.seyali-agent");
  assert.equal(distribution.protocolScheme, "seyali-agent");
  assert.equal(distribution.sharedProtocolScheme, "openwork");
  assert.equal(distribution.updates, "managed");
  assert.equal(distribution.cliCommand, "seyali");
  assert.equal(distribution.branded, true);
  assert.equal(ENTERPRISE_DESKTOP_DISTRIBUTION.branded, false);
});

test("a brand names its control plane and logo, and leaves them out when invalid", () => {
  const brand = desktopBrand({ ...seyaliBrand, controlPlaneName: " Seyali Admin Console ", logo: "branding/seyali/icon.png" });
  assert.equal(brand.controlPlaneName, "Seyali Admin Console");
  assert.equal(brand.logo, "branding/seyali/icon.png");
  assert.equal(desktopBrand(seyaliBrand).controlPlaneName, null);
  assert.equal(desktopBrand({ ...seyaliBrand, logo: "../secrets.png" }).logo, null);
  assert.equal(desktopBrand({ ...seyaliBrand, logo: "branding/logo.exe" }).logo, null);
  assert.equal(ENTERPRISE_DESKTOP_DISTRIBUTION.controlPlaneName, null);
});

test("a brand without a valid command installs none", () => {
  assert.equal(desktopBrand({ ...seyaliBrand, cliCommand: "rm -rf" }).cliCommand, null);
  assert.equal(desktopBrand({ ...seyaliBrand, cliCommand: undefined }).cliCommand, null);
});

test("public and cloud builds ignore a brand", () => {
  for (const packageFlavor of ["public", "cloud"]) {
    const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor, packageBrand: seyaliBrand });
    assert.notEqual(distribution.appName, "Seyali Agent");
  }
});

for (const [name, brand] of [
  ["missing name", { ...seyaliBrand, appName: " " }],
  ["one-part identifier", { ...seyaliBrand, appIdentifier: "seyali" }],
  ["scheme with a colon", { ...seyaliBrand, protocolScheme: "seyali:agent" }],
  ["not an object", "Seyali Agent"],
]) {
  test(`an invalid brand falls back to the stock enterprise build: ${name}`, () => {
    assert.equal(desktopBrand(brand), null);
    assert.equal(
      resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: brand }),
      ENTERPRISE_DESKTOP_DISTRIBUTION,
    );
  });
}

test("brand links are rewritten to the shared scheme; others are untouched", () => {
  const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: seyaliBrand });
  assert.equal(normalizeBrandDeepLink("seyali-agent://connect?token=x", distribution), "openwork://connect?token=x");
  assert.equal(normalizeBrandDeepLink("openwork://den-auth?grant=y", distribution), "openwork://den-auth?grant=y");
  assert.equal(normalizeBrandDeepLink("https://paraframes.org", distribution), "https://paraframes.org");
  assert.equal(normalizeBrandDeepLink("seyali-agent://x", ENTERPRISE_DESKTOP_DISTRIBUTION), "seyali-agent://x");
});

test("a branded build opens new browser tabs blank instead of on a search engine", () => {
  const branded = resolveDesktopDistribution({
    isPackaged: true,
    packageFlavor: "enterprise",
    packageBrand: { appName: "Acme Agent", appIdentifier: "com.acme.agent", protocolScheme: "acme-agent" },
  });
  assert.equal(branded.branded, true);
  assert.equal(browserNewTabUrl(branded), "about:blank");
  assert.equal(browserNewTabUrl(ENTERPRISE_DESKTOP_DISTRIBUTION), undefined);
});
