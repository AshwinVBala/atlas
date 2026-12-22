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

/** The brand logo as a data URL the renderer can show, or null when there is none or it cannot be read. */
export function brandLogoDataUrl(appRoot, logo) {
  if (typeof logo !== "string" || !logo) return null;
  const type = LOGO_TYPES[path.extname(logo).toLowerCase()];
  const root = path.resolve(appRoot);
  const file = path.resolve(root, logo);
  if (!type || !file.startsWith(`${root}${path.sep}`)) return null;
  try {
    const bytes = readFileSync(file);
    if (bytes.byteLength === 0 || bytes.byteLength > LOGO_MAX_BYTES) return null;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } catch {
    return null;
  }
}

/** What the renderer reads as `meta.distribution`: the distribution plus its logo, ready to show. */
export function rendererDistributionInfo(distribution, appRoot) {
  const { logo, ...rest } = distribution;
  return Object.freeze({ ...rest, logoUrl: brandLogoDataUrl(appRoot, logo) });
}
