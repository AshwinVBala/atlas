import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type { DesktopDistributionInfo } from "@openwork/types/desktop-ipc";
import { OPENWORK_PRODUCT_BRAND, openworkServicesOfferedFor, parseDistributionInfo, productBrandFor } from "@openwork/types/product-brand";
import { readProductBrand } from "../src/app/lib/desktop";
import { t } from "../src/i18n";
import en from "../src/i18n/locales/en";
import { resolveControlPlaneDisplay } from "../src/react-app/infra/control-plane-display";
import { defaultShellConfig } from "../src/react-app/shell/shell-config";

const seyali: DesktopDistributionInfo = {
  flavor: "enterprise",
  appName: "Seyali Agent",
  appIdentifier: "org.paraframes.seyali-agent",
  protocolScheme: "seyali-agent",
  requireSignin: true,
  requireActivation: true,
  branded: true,
  controlPlaneName: "Seyali Admin Console",
  logoUrl: "data:image/png;base64,AAAA",
};

const openworkEnterprise: DesktopDistributionInfo = {
  flavor: "enterprise",
  appName: "OpenWork Enterprise",
  appIdentifier: "com.differentai.openwork",
  protocolScheme: "openwork",
  requireSignin: true,
  requireActivation: true,
  branded: false,
};

const OPENWORK_HOSTED_PRODUCTS = /OpenWork (?:Models|Free|Web)\b/g;

let ownedDom = false;

function useDistribution(distribution: DesktopDistributionInfo | undefined) {
  Reflect.set(window, "__OPENWORK_ELECTRON__", distribution ? { meta: { distribution } } : undefined);
}

beforeEach(() => {
  ownedDom = !GlobalRegistrator.isRegistered;
  if (ownedDom) GlobalRegistrator.register({ url: "http://localhost/" });
});

afterEach(async () => {
  useDistribution(undefined);
  if (ownedDom) await GlobalRegistrator.unregister();
});

test("an unbranded distribution keeps the OpenWork names", () => {
  expect(productBrandFor(openworkEnterprise)).toBe(OPENWORK_PRODUCT_BRAND);
  useDistribution(openworkEnterprise);
  expect(readProductBrand().appName).toBe("OpenWork");
  expect(t("welcome.title")).toBe("Welcome to OpenWork");
  expect(t("welcome.sign_in_cloud")).toBe("Sign in to OpenWork Cloud");
  expect(t("extensions.open_in_den")).toBe("Open in Den");
  expect(t("settings.feedback_title")).toBe("Help shape OpenWork");
  expect(defaultShellConfig()).toMatchObject({ appName: "OpenWork", feedbackButton: true, docsButton: true });
});

test("a branded distribution names its product and its own control plane", () => {
  expect(productBrandFor(seyali)).toEqual({
    branded: true,
    appName: "Seyali Agent",
    controlPlaneName: "Seyali Admin Console",
    cloudName: "Seyali Admin Console",
    gatewayName: "Seyali Admin Console",
    logoUrl: "data:image/png;base64,AAAA",
  });
  useDistribution(seyali);
  expect(t("welcome.title")).toBe("Welcome to Seyali Agent");
  expect(t("welcome.sign_in_cloud")).toBe("Sign in to Seyali Admin Console");
  expect(t("extensions.open_in_den")).toBe("Open in Seyali Admin Console");
  expect(t("connect.confirm_title", { appName: "Acme Agent", org: "Acme" })).toBe("Set up Acme Agent for Acme?");
  expect(defaultShellConfig()).toMatchObject({ appName: "Seyali Agent", feedbackButton: false, docsButton: false });
});

test("no English string names OpenWork or Den in a branded build", () => {
  useDistribution(seyali);
  const leftovers = Object.keys(en).map((key) => [key, t(key, { count: 2 })] as const)
    .filter(([, text]) => /OpenWork|\bDen\b|\{(?:appName|controlPlaneName|cloudName)\}/.test(text.replace(OPENWORK_HOSTED_PRODUCTS, "")));
  expect(leftovers).toEqual([]);
});

test("a branded control plane that is not OpenWork's hosted cloud hides OpenWork's hosted services", () => {
  const brand = productBrandFor(seyali);
  expect(openworkServicesOfferedFor(brand, false)).toBe(false);
  expect(openworkServicesOfferedFor(brand, true)).toBe(true);
  expect(openworkServicesOfferedFor(OPENWORK_PRODUCT_BRAND, false)).toBe(true);
  useDistribution(seyali);
  expect(resolveControlPlaneDisplay({ baseUrl: "https://seyali.paraframes.example", distributionFlavor: "enterprise" }).serviceName).toBe("Seyali Admin Console");
  expect(resolveControlPlaneDisplay({ baseUrl: "https://app.openworklabs.com", distributionFlavor: "enterprise" }).serviceName).toBe("OpenWork Cloud");
});

test("a malformed build distribution is ignored", () => {
  expect(parseDistributionInfo("")).toBeNull();
  expect(parseDistributionInfo("{")).toBeNull();
  expect(parseDistributionInfo(JSON.stringify({ flavor: "enterprise" }))).toBeNull();
  expect(parseDistributionInfo(JSON.stringify(seyali))).toEqual(seyali);
});

test("the web build reads the brand chosen at build time", async () => {
  const child = Bun.spawn([process.execPath, "--eval", `
    import { readProductBrand } from './src/app/lib/desktop';
    import { t } from './src/i18n';
    process.stdout.write(JSON.stringify([readProductBrand().appName, t("welcome.title")]));
  `], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, VITE_OPENWORK_DISTRIBUTION: JSON.stringify(seyali) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(code, error).toBe(0);
  expect(JSON.parse(output)).toEqual(["Seyali Agent", "Welcome to Seyali Agent"]);
});
