import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { brandAppIconPath, brandDocumentHtml, brandLogoDataUrl, readBuilderConfigDistribution, rendererDistributionInfo } from "./desktop-brand-config.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the Seyali builder config resolves to the branded enterprise distribution", () => {
  const distribution = readBuilderConfigDistribution(path.join(desktopRoot, "electron-builder.seyali.yml"));
  assert.equal(distribution.flavor, "enterprise");
  assert.equal(distribution.branded, true);
  assert.equal(distribution.appName, "Seyali Agent");
  assert.equal(distribution.controlPlaneName, "Seyali Admin Console");
  assert.equal(distribution.logo, "branding/seyali/icon.png");
});

test("the Seyali build packages only Windows, with the brand logo as its icon", () => {
  const config = parse(readFileSync(path.join(desktopRoot, "electron-builder.seyali.yml"), "utf8"));
  const logo = config.extraMetadata.openworkBrand.logo;
  // The Mac app is the native app in apps/macos; this Electron build is the Windows app.
  for (const key of ["mac", "dmg", "mas", "linux", "appImage", "deb", "rpm", "snap"]) assert.equal(key in config, false, key);
  assert.equal(config.win.icon, logo);
  assert.ok(config.files.includes(logo));
  const scripts = JSON.parse(readFileSync(path.join(desktopRoot, "package.json"), "utf8")).scripts;
  assert.match(scripts["package:electron:seyali"], /--config electron-builder\.seyali\.yml --win$/);
  // cmd.exe runs package scripts on Windows and cannot read a POSIX `NAME=value command` prefix.
  assert.match(scripts["package:electron:seyali"], /^pnpm run build:electron --brand-config electron-builder\.seyali\.yml && /);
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

test("a branded app takes its window, dock and launcher icon from its PNG logo and never OpenWork's", () => {
  const root = mkdtempSync(path.join(tmpdir(), "brand-icon-"));
  mkdirSync(path.join(root, "branding"));
  writeFileSync(path.join(root, "branding", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(path.join(root, "branding", "logo.svg"), "<svg/>");
  assert.equal(brandAppIconPath(root, "branding/logo.png", existsSync), path.join(root, "branding", "logo.png"));
  assert.equal(brandAppIconPath(root, "branding/logo.svg", existsSync), null);
  assert.equal(brandAppIconPath(root, "branding/missing.png", existsSync), null);
  assert.equal(brandAppIconPath(root, "../outside.png", () => true), null);
  assert.equal(brandAppIconPath(root, null, existsSync), null);
});

const INDEX_HTML = `<head>
    <title>__OPENWORK_APP_NAME__</title>

    <link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />
    <link rel="icon" type="image/svg+xml" href="/openwork-mark.svg" />
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
    <link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />
    <script></script>
</head>`;

test("OpenWork's page keeps its own name, favicons and manifest", () => {
  const html = brandDocumentHtml(INDEX_HTML, null);
  assert.equal(html, INDEX_HTML.replace("__OPENWORK_APP_NAME__", "OpenWork"));
  assert.equal(brandDocumentHtml(INDEX_HTML, { branded: false, appName: "OpenWork Enterprise", logoUrl: null }), html);
});

test("a branded page names its product and uses its logo as the only favicon", () => {
  const logoUrl = "data:image/png;base64,QlJBTkQ=";
  const html = brandDocumentHtml(INDEX_HTML, { branded: true, appName: "Seyali <Agent>", logoUrl });
  assert.match(html, /<title>Seyali &#60;Agent&#62;<\/title>/);
  assert.doesNotMatch(html, /openwork|favicon-|manifest/);
  assert.deepEqual([...html.matchAll(/<link rel="([^"]+)" href="([^"]+)" \/>/g)].map((match) => [match[1], match[2]]), [
    ["icon", logoUrl],
    ["apple-touch-icon", logoUrl],
  ]);
  assert.match(html, /\n    <link rel="icon" href="data:image\/png;base64,QlJBTkQ=" \/>\n    <link rel="apple-touch-icon"[^\n]*\n    <script>/);
  const withoutLogo = brandDocumentHtml(INDEX_HTML, { branded: true, appName: "Seyali Agent", logoUrl: null });
  assert.doesNotMatch(withoutLogo, /<link/);
});

test("the real index.html swaps every OpenWork icon link in a branded build", () => {
  const source = readFileSync(path.join(desktopRoot, "..", "app", "index.html"), "utf8");
  const html = brandDocumentHtml(source, { branded: true, appName: "Seyali Agent", logoUrl: "data:image/png;base64,AA==" });
  assert.doesNotMatch(html, /openwork-mark|favicon-|apple-touch-icon\.png|manifest\.webmanifest|__OPENWORK_APP_NAME__/);
  assert.equal([...html.matchAll(/<link /g)].length, 2);
});
