/** @jsxImportSource react */
import { afterAll, afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DesktopDistributionInfo } from "@openwork/types/desktop-ipc";

const ownedDom = typeof window === "undefined";
if (ownedDom) GlobalRegistrator.register({ url: "http://localhost/" });
const { renderToStaticMarkup } = await import("react-dom/server");
const { initializeDenBootstrapConfig, setDenBootstrapConfig } = await import("../src/app/lib/den");
const { thirdPartyRequestsAllowed } = await import("../src/app/lib/enterprise-activation");
const { faviconUrlForHref } = await import("../src/lib/favicon");
const { resolveExtensionIconUrl } = await import("../src/react-app/design-system/extension-icon-src");
const { ProviderIcon } = await import("../src/react-app/design-system/provider-icon");
const { Source, SourceContent, SourceTrigger } = await import("../src/components/ui/source");
const { HoverCard } = await import("../src/components/ui/hover-card");

const branded: DesktopDistributionInfo = {
  flavor: "enterprise",
  appName: "Acme Agent",
  appIdentifier: "com.acme.agent",
  protocolScheme: "acme-agent",
  requireSignin: true,
  requireActivation: true,
  branded: true,
  controlPlaneName: "Acme Console",
};

function useDistribution(distribution: DesktopDistributionInfo | undefined) {
  Reflect.set(window, "__OPENWORK_ELECTRON__", distribution ? { meta: { distribution } } : undefined);
}

async function useBrandedBuildOnOwnServer() {
  await initializeDenBootstrapConfig();
  await setDenBootstrapConfig({ baseUrl: "https://console.acme.test", apiBaseUrl: "https://console.acme.test" });
  useDistribution(branded);
}

afterEach(() => useDistribution(undefined));
afterAll(async () => {
  if (ownedDom) await GlobalRegistrator.unregister();
});

const THIRD_PARTY = /cdn\.simpleicons\.org|google\.com\/s2\/favicons/;

function markup() {
  return [
    renderToStaticMarkup(<ProviderIcon providerId="google" />),
    renderToStaticMarkup(<ProviderIcon providerId="lpr_acme" providerName="Acme Gemini" baseUrl="https://models.acme.test/v1" />),
    renderToStaticMarkup(<HoverCard><Source href="https://example.com/page"><SourceTrigger showFavicon /><SourceContent title="Example" /></Source></HoverCard>),
  ].join("\n");
}

test("the unbranded build keeps its third-party icon lookups", () => {
  expect(thirdPartyRequestsAllowed()).toBe(true);
  expect(resolveExtensionIconUrl({ iconSlug: "notion" })).toBe("https://cdn.simpleicons.org/notion");
  expect(resolveExtensionIconUrl({ serviceUrl: "https://mcp.example.com/sse" })).toBe("https://www.google.com/s2/favicons?sz=64&domain=example.com");
  expect(faviconUrlForHref("https://docs.example.com/a")).toBe("https://www.google.com/s2/favicons?domain=docs.example.com&sz=32");
  expect(renderToStaticMarkup(<ProviderIcon providerId="google" />)).toContain("https://cdn.simpleicons.org/googlegemini");
});

test("a branded build on its own server uses bundled icons and never names a third-party icon host", async () => {
  await useBrandedBuildOnOwnServer();
  expect(thirdPartyRequestsAllowed()).toBe(false);
  expect(resolveExtensionIconUrl({ iconSlug: "notion" })).toBe("/ext-notion.svg");
  expect(resolveExtensionIconUrl({ iconSlug: "microsoft" })).toBe("/ext-microsoft-365.svg");
  expect(resolveExtensionIconUrl({ iconSlug: "semanticscholar" })).toBeUndefined();
  expect(resolveExtensionIconUrl({ serviceUrl: "https://mcp.example.com/sse" })).toBeUndefined();
  expect(resolveExtensionIconUrl({ iconSrc: "/ext-slack.svg" })).toBe("/ext-slack.svg");
  expect(faviconUrlForHref("https://docs.example.com/a")).toBeNull();
  expect(markup()).not.toMatch(THIRD_PARTY);
});
