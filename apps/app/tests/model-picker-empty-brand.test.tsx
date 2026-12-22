/** @jsxImportSource react */
import { afterAll, afterEach, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { DesktopDistributionInfo } from "@openwork/types/desktop-ipc";

const ownedDom = typeof window === "undefined";
if (ownedDom) GlobalRegistrator.register({ url: "http://localhost/" });
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ModelPickerList } = await import("../src/react-app/domains/models/model-picker-list");
const { TooltipProvider } = await import("../src/components/ui/tooltip");
const { createDefaultPlatform, PlatformProvider } = await import("../src/react-app/kernel/platform");
const { initializeDenBootstrapConfig, setDenBootstrapConfig } = await import("../src/app/lib/den");
const previousAct = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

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

afterEach(() => useDistribution(undefined));
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousAct);
  if (ownedDom) await GlobalRegistrator.unregister();
});

async function emptyPickerText() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<PlatformProvider value={createDefaultPlatform()}>
    <TooltipProvider>
      <ModelPickerList options={[]} current={{ providerID: "none", modelID: "none" }} query="" onQueryChange={() => {}} onSelect={() => {}} onConnectProvider={() => {}} autoFocusSearch={false} />
    </TooltipProvider>
  </PlatformProvider>));
  const text = host.querySelector('[data-testid="model-catalog-empty"]')?.textContent ?? "";
  await act(async () => root.unmount());
  host.remove();
  return text;
}

test("the empty model picker offers OpenWork Free only where OpenWork's services are offered", async () => {
  expect(await emptyPickerText()).toContain("Connect a provider, or turn OpenWork Free back on in AI providers.");
  await initializeDenBootstrapConfig();
  await setDenBootstrapConfig({ baseUrl: "https://console.acme.test", apiBaseUrl: "https://console.acme.test" });
  useDistribution(branded);
  const text = await emptyPickerText();
  expect(text).toContain("Connect a provider in AI providers.");
  expect(text).not.toContain("OpenWork");
});
