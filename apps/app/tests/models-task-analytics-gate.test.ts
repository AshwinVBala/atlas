import { afterAll, expect, mock, test } from "bun:test";
import type { DesktopDistributionInfo } from "@openwork/types/desktop-ipc";
import { OPENWORK_DISTRIBUTION, productBrandFor } from "@openwork/types/product-brand";
import type { DenSettings } from "../src/app/lib/den-types";

const brandedEnterprise: DesktopDistributionInfo = {
  flavor: "enterprise",
  appName: "Acme Agent",
  appIdentifier: "com.acme.agent",
  protocolScheme: "acme-agent",
  requireSignin: true,
  requireActivation: true,
  branded: true,
  controlPlaneName: "Acme Console",
};
let distribution: DesktopDistributionInfo = brandedEnterprise;
let settings: DenSettings = { baseUrl: "https://console.acme.test", authToken: "token-a", activeOrgId: "org_a" };

mock.module("../src/app/lib/den", () => ({
  HOSTED_DEFAULT_DEN_BASE_URL: "https://app.openworklabs.com",
  isHostedDenHost: (hostname: string) => hostname === "app.openworklabs.com",
  readDenSettings: () => settings,
  resolveDenBaseUrls: (input: { baseUrl: string; apiBaseUrl?: string }) => ({ baseUrl: input.baseUrl, apiBaseUrl: input.apiBaseUrl ?? input.baseUrl }),
}));
mock.module("../src/app/lib/runtime-env", () => ({ isDesktopRuntime: () => false }));
mock.module("../src/app/lib/desktop", () => ({
  desktopFetchViaMain: () => Promise.reject(new Error("unused")),
  readDesktopDistributionInfo: () => distribution,
  readProductBrand: () => productBrandFor(distribution),
}));

const requested: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (url: string | URL | Request) => {
  requested.push(String(url));
  return Response.json({ enabled: false, consentedAt: null });
}, { preconnect: originalFetch.preconnect });
afterAll(() => { globalThis.fetch = originalFetch; });

const { observeModelsTaskEvent } = await import("../src/app/lib/models-task-analytics");

const assistantMessage = {
  type: "message.updated",
  properties: { info: { id: "msg_1", sessionID: "ses_1", parentID: "msg_0", role: "assistant", providerID: "openwork", time: { created: 1 } } },
};

test("a branded build on its own organization server never asks for model analytics settings", async () => {
  observeModelsTaskEvent("ws_1", assistantMessage);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(requested).toEqual([]);
});

test("an unbranded build still checks its organization's model analytics settings", async () => {
  distribution = OPENWORK_DISTRIBUTION;
  settings = { baseUrl: "https://den.example.test", authToken: "token-b", activeOrgId: "org_b" };
  observeModelsTaskEvent("ws_1", assistantMessage);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(requested).toEqual(["https://den.example.test/v1/inference/analytics/settings"]);
});
