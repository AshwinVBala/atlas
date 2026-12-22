import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { resolveDesktopDistribution } from "./desktop-distribution.mjs";

const LOGO_TYPES = Object.freeze({ ".png": "image/png", ".svg": "image/svg+xml" });
const LOGO_MAX_BYTES = 512 * 1024;

/**
 * The distribution an electron-builder config (such as electron-builder.seyali.yml) would package,
 * read from its `extraMetadata`. Development, the headless web run and tests use it to show a brand
 * without building an installer.
 */
export function readBuilderConfigDistribution(configPath) {
  const config = parse(readFileSync(configPath, "utf8"));
  const metadata = config && typeof config === "object" && config.extraMetadata && typeof config.extraMetadata === "object"
    ? config.extraMetadata
    : {};
  return resolveDesktopDistribution({
    isPackaged: true,
    environmentFlavor: undefined,
    packageFlavor: typeof metadata.openworkDistribution === "string" ? metadata.openworkDistribution : undefined,
    packageBrand: metadata.openworkBrand,
  });
}

/** The brand logo file inside the app, or null when the brand has none or names a file outside it. */
export function brandLogoPath(appRoot, logo) {
  if (typeof logo !== "string" || !logo || !LOGO_TYPES[path.extname(logo).toLowerCase()]) return null;
  const root = path.resolve(appRoot);
  const file = path.resolve(root, logo);
  return file.startsWith(`${root}${path.sep}`) ? file : null;
}

/**
 * The image the operating system shows for a branded app (window, dock, taskbar, notifications): the brand logo when
 * it is a PNG, which every platform can draw. A branded app never falls back to OpenWork's icon.
 */
export function brandAppIconPath(appRoot, logo, exists) {
  const file = brandLogoPath(appRoot, logo);
  return file && path.extname(file).toLowerCase() === ".png" && exists(file) ? file : null;
}

/** The brand logo as a data URL the renderer can show, or null when there is none or it cannot be read. */
export function brandLogoDataUrl(appRoot, logo) {
  const file = brandLogoPath(appRoot, logo);
  if (!file) return null;
  const type = LOGO_TYPES[path.extname(file).toLowerCase()];
  try {
    const bytes = readFileSync(file);
    if (bytes.byteLength === 0 || bytes.byteLength > LOGO_MAX_BYTES) return null;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

const DOCUMENT_ICON_LINK = /^[ \t]*<link rel="(?:manifest|icon|apple-touch-icon)"[^>]*>\r?\n/gm;

/**
 * The app's index.html for a distribution: the product name in place of `__OPENWORK_APP_NAME__` and, in a branded
 * build, the brand logo in place of OpenWork's favicons and web app manifest.
 */
export function brandDocumentHtml(html, distribution) {
  const branded = Boolean(distribution?.branded);
  const named = html.replaceAll("__OPENWORK_APP_NAME__", escapeHtml(branded ? distribution.appName : "OpenWork"));
  if (!branded) return named;
  let placed = false;
  return named.replace(DOCUMENT_ICON_LINK, (line) => {
    if (placed) return "";
    placed = true;
    const indent = line.slice(0, line.length - line.trimStart().length);
    const href = distribution.logoUrl ? escapeHtml(distribution.logoUrl) : "";
    return href ? `${indent}<link rel="icon" href="${href}" />\n${indent}<link rel="apple-touch-icon" href="${href}" />\n` : "";
  });
}

/** What the renderer reads as `meta.distribution`: the distribution plus its logo, ready to show. */
export function rendererDistributionInfo(distribution, appRoot) {
  const { logo, ...rest } = distribution;
  return Object.freeze({ ...rest, logoUrl: brandLogoDataUrl(appRoot, logo) });
}
