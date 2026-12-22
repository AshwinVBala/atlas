// Brand fields every distribution carries; a white-label build fills them in (see desktopBrand).
const UNBRANDED = Object.freeze({
  branded: false,
  /** @type {string | null} */ sharedProtocolScheme: null,
  /** @type {string | null} */ cliCommand: null,
  /** @type {"managed" | null} */ updates: null,
  /** @type {string | null} */ controlPlaneName: null,
  /** @type {string | null} */ logo: null,
});

export const PUBLIC_DESKTOP_DISTRIBUTION = Object.freeze({
  flavor: "public",
  appName: "OpenWork",
  appIdentifier: "com.differentai.openwork",
  protocolScheme: "openwork",
  requireSignin: false,
  requireActivation: false,
  ...UNBRANDED,
});

export const CLOUD_DESKTOP_DISTRIBUTION = Object.freeze({
  flavor: "cloud",
  appName: "OpenWork Cloud",
  appIdentifier: "com.differentai.openwork",
  protocolScheme: "openwork",
  requireSignin: true,
  requireActivation: false,
  ...UNBRANDED,
});

export const ENTERPRISE_DESKTOP_DISTRIBUTION = Object.freeze({
  flavor: "enterprise",
  appName: "OpenWork Enterprise",
  appIdentifier: "com.differentai.openwork",
  protocolScheme: "openwork",
  requireSignin: true,
  requireActivation: true,
  ...UNBRANDED,
});

const BRAND_APP_ID = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){2,}$/;
const BRAND_SCHEME = /^[a-z][a-z0-9+.-]{1,31}$/;
const BRAND_COMMAND = /^[a-z][a-z0-9-]{0,31}$/;
const BRAND_LOGO = /^(?!.*\.\.)[a-z0-9][a-z0-9_./-]{0,127}\.(png|svg)$/i;
// Den's sign-in hands off to `openwork://den-auth`, so a branded build keeps answering on the shared scheme.
const SHARED_PROTOCOL_SCHEME = "openwork";

/**
 * A white-label overlay from package metadata (`openworkBrand`, written by electron-builder's extraMetadata).
 * Only enterprise builds take a brand: they already require Den sign-in and send no analytics or error reports.
 * Returns null for anything that is not a complete, valid brand, so a bad build falls back to the stock name.
 */
export function desktopBrand(value) {
  if (!value || typeof value !== "object") return null;
  const appName = typeof value.appName === "string" ? value.appName.trim() : "";
  const appIdentifier = typeof value.appIdentifier === "string" ? value.appIdentifier.trim() : "";
  const protocolScheme = typeof value.protocolScheme === "string" ? value.protocolScheme.trim() : "";
  if (!appName || appName.length > 64) return null;
  if (!BRAND_APP_ID.test(appIdentifier) || !BRAND_SCHEME.test(protocolScheme)) return null;
  // Optional: the terminal command the app can install on PATH, which runs the bundled engine.
  const cliCommand = typeof value.cliCommand === "string" && BRAND_COMMAND.test(value.cliCommand.trim())
    ? value.cliCommand.trim()
    : null;
  // Optional: what the organization's own server is called in the app, in place of Den and OpenWork Cloud.
  const controlPlaneName = typeof value.controlPlaneName === "string" && value.controlPlaneName.trim().length <= 64
    ? value.controlPlaneName.trim() || null
    : null;
  // Optional: the sidebar logo, a PNG or SVG path inside the app package.
  const logo = typeof value.logo === "string" && BRAND_LOGO.test(value.logo.trim()) ? value.logo.trim() : null;
  return Object.freeze({
    branded: true,
    appName,
    appIdentifier,
    protocolScheme,
    cliCommand,
    controlPlaneName,
    logo,
    sharedProtocolScheme: SHARED_PROTOCOL_SCHEME,
    // A branded build is distributed by its organization's IT, never from OpenWork's release feed.
    updates: "managed",
  });
}

export function browserNewTabUrl(distribution) {
  return distribution.branded ? "about:blank" : undefined;
}

/** Rewrites a link on a brand's own scheme to the shared scheme every parser in the app understands. */
export function normalizeBrandDeepLink(url, distribution) {
  if (typeof url !== "string" || !distribution.sharedProtocolScheme) return url;
  const prefix = `${distribution.protocolScheme}:`;
  if (!url.toLowerCase().startsWith(prefix)) return url;
  return `${distribution.sharedProtocolScheme}:${url.slice(prefix.length)}`;
}

function normalizeFlavor(value) {
  const flavor = value?.trim().toLowerCase();
  return flavor === "cloud" || flavor === "enterprise" ? flavor : "public";
}

/**
 * Packaged builds trust only electron-builder's immutable package metadata.
 * The environment override exists solely so development and coded evals can
 * exercise the enterprise gate without producing a signed installer.
 */
export function resolveDesktopDistribution({
  isPackaged,
  packageFlavor,
  environmentFlavor,
  packageBrand,
}) {
  const flavor = normalizeFlavor(
    isPackaged ? packageFlavor : (environmentFlavor || packageFlavor),
  );
  if (flavor === "cloud") return CLOUD_DESKTOP_DISTRIBUTION;
  if (flavor === "enterprise") {
    const brand = desktopBrand(packageBrand);
    return brand ? Object.freeze({ ...ENTERPRISE_DESKTOP_DISTRIBUTION, ...brand }) : ENTERPRISE_DESKTOP_DISTRIBUTION;
  }
  return PUBLIC_DESKTOP_DISTRIBUTION;
}

/**
 * Whether this install may send error reports to a service OpenWork operates.
 * OpenWork Enterprise never does: it runs against an organization's own
 * deployment, and what happens there stays there.
 */
export function desktopErrorReportingAllowed(distribution) {
  return distribution.flavor !== "enterprise";
}

export function enterpriseActivationComplete(config) {
  if (!config || typeof config !== "object") return false;
  const activation = config.enterpriseActivation;
  if (
    !activation
    || typeof activation !== "object"
    || typeof activation.activatedAt !== "string"
    || !activation.activatedAt.trim()
    || typeof activation.denBaseUrl !== "string"
  ) return false;

  try {
    const { protocol } = new URL(activation.denBaseUrl.trim());
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function desktopActivationRequired(distribution, config) {
  const requireActivation = distribution.flavor === "enterprise"
    ? distribution.requireActivation
    : (typeof config?.requireActivation === "boolean"
        ? config.requireActivation
        : distribution.requireActivation);
  return requireActivation && !enterpriseActivationComplete(config);
}

const ENTERPRISE_PREACTIVATION_COMMANDS = new Set([
  "__showContextMenu",
  "__cancelContextMenu",
  "__fetch",
  "appBuildInfo",
  "connectLinkAccept",
  "connectLinkVerify",
  "getDesktopBootstrapConfig",
  "setDesktopBootstrapConfig",
  "resolveEnterpriseActivationTarget",
]);

export function enterprisePreactivationCommandAllowed(command) {
  return ENTERPRISE_PREACTIVATION_COMMANDS.has(command);
}
