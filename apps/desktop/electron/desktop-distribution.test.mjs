import assert from "node:assert/strict";
import test from "node:test";
import {
  desktopActivationRequired,
  desktopBrand,
  desktopDocsUrl,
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

const atlasBrand = {
  appName: "Atlas Agent",
  appIdentifier: "org.paraframes.atlas-agent",
  protocolScheme: "atlas-agent",
  cliCommand: "atlas",
};

test("an enterprise build takes a valid brand and keeps enterprise behaviour", () => {
  const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: atlasBrand });
  assert.equal(distribution.flavor, "enterprise");
  assert.equal(distribution.requireSignin, true);
  assert.equal(distribution.requireActivation, true);
  assert.equal(distribution.appName, "Atlas Agent");
  assert.equal(distribution.appIdentifier, "org.paraframes.atlas-agent");
  assert.equal(distribution.protocolScheme, "atlas-agent");
  assert.equal(distribution.sharedProtocolScheme, "openwork");
  assert.equal(distribution.updates, "managed");
  assert.equal(distribution.cliCommand, "atlas");
  assert.equal(distribution.branded, true);
  assert.equal(ENTERPRISE_DESKTOP_DISTRIBUTION.branded, false);
});

test("a brand without a valid command installs none", () => {
  assert.equal(desktopBrand({ ...atlasBrand, cliCommand: "rm -rf" }).cliCommand, null);
  assert.equal(desktopBrand({ ...atlasBrand, cliCommand: undefined }).cliCommand, null);
});

test("public and cloud builds ignore a brand", () => {
  for (const packageFlavor of ["public", "cloud"]) {
    const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor, packageBrand: atlasBrand });
    assert.notEqual(distribution.appName, "Atlas Agent");
  }
});

for (const [name, brand] of [
  ["missing name", { ...atlasBrand, appName: " " }],
  ["one-part identifier", { ...atlasBrand, appIdentifier: "atlas" }],
  ["scheme with a colon", { ...atlasBrand, protocolScheme: "atlas:agent" }],
  ["not an object", "Atlas Agent"],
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
  const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: atlasBrand });
  assert.equal(normalizeBrandDeepLink("atlas-agent://connect?token=x", distribution), "openwork://connect?token=x");
  assert.equal(normalizeBrandDeepLink("openwork://den-auth?grant=y", distribution), "openwork://den-auth?grant=y");
  assert.equal(normalizeBrandDeepLink("https://paraframes.org", distribution), "https://paraframes.org");
  assert.equal(normalizeBrandDeepLink("atlas-agent://x", ENTERPRISE_DESKTOP_DISTRIBUTION), "atlas-agent://x");
});

test("a brand carries its organization's feedback and docs links", () => {
  const distribution = resolveDesktopDistribution({
    isPackaged: true,
    packageFlavor: "enterprise",
    packageBrand: { ...atlasBrand, feedbackUrl: " https://help.example.org/feedback ", docsUrl: "https://help.example.org/docs" },
  });
  assert.equal(distribution.feedbackUrl, "https://help.example.org/feedback");
  assert.equal(distribution.docsUrl, "https://help.example.org/docs");
  assert.equal(desktopDocsUrl(distribution, "https://openworklabs.com/docs"), "https://help.example.org/docs");
});

test("a brand without valid links opens no docs", () => {
  for (const docsUrl of [undefined, "", "javascript:alert(1)", "file:///etc/passwd", "not a url"]) {
    const brand = desktopBrand({ ...atlasBrand, docsUrl, feedbackUrl: docsUrl });
    assert.equal(brand.docsUrl, null);
    assert.equal(brand.feedbackUrl, null);
    const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor: "enterprise", packageBrand: { ...atlasBrand, docsUrl } });
    assert.equal(desktopDocsUrl(distribution, "https://openworklabs.com/docs"), null);
  }
});

test("unbranded builds keep OpenWork's docs and carry no brand links", () => {
  for (const packageFlavor of ["public", "cloud", "enterprise"]) {
    const distribution = resolveDesktopDistribution({ isPackaged: true, packageFlavor });
    assert.equal(distribution.feedbackUrl, null);
    assert.equal(distribution.docsUrl, null);
    assert.equal(desktopDocsUrl(distribution, "https://openworklabs.com/docs"), "https://openworklabs.com/docs");
  }
});
