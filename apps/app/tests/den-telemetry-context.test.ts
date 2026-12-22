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
const unbrandedEnterprise: DesktopDistributionInfo = { ...OPENWORK_DISTRIBUTION, flavor: "enterprise", requireSignin: true, requireActivation: true };
let distribution: DesktopDistributionInfo = OPENWORK_DISTRIBUTION;

let settings: DenSettings = { baseUrl: "https://den.example.test", authToken: "token-a", activeOrgId: "org_a" };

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

const sent: { url: string; authorization: string; count: number }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
  const events = typeof body === "object" && body !== null && "events" in body && Array.isArray(body.events) ? body.events : [];
  sent.push({ url: String(url), authorization: headers.get("authorization") ?? "", count: events.length });
  return new Response(null, { status: 204 });
}, { preconnect: originalFetch.preconnect });
afterAll(() => { globalThis.fetch = originalFetch; });

const { resolveDenTelemetryIngestUrl, telemetryContextKey, trackTelemetryEvent } = await import("../src/app/lib/den-telemetry");

test("the context key changes with the account or the organization", () => {
  const base: DenSettings = { baseUrl: "https://den.example.test", authToken: "token-a", activeOrgId: "org_a" };
  expect(telemetryContextKey({ ...base, authToken: null })).toBeNull();
  expect(telemetryContextKey(base)).not.toBe(telemetryContextKey({ ...base, activeOrgId: "org_b" }));
  expect(telemetryContextKey(base)).not.toBe(telemetryContextKey({ ...base, authToken: "token-b" }));
});

test("events queued under one organization are never sent under another", async () => {
  trackTelemetryEvent("session.active", { sessionId: "recorded-in-org-a" });
  settings = { baseUrl: "https://den.example.test", authToken: "token-b", activeOrgId: "org_b" };
  for (let index = 0; index < 50; index += 1) trackTelemetryEvent("session.active", { sessionId: `org-b-${index}` });
  await Promise.resolve();
  expect(sent).toEqual([{ url: "https://den.example.test/v1/telemetry/ingest", authorization: "Bearer token-b", count: 50 }]);
});

test("an unbranded enterprise build still reports to its own organization server", () => {
  distribution = unbrandedEnterprise;
  const own: DenSettings = { baseUrl: "https://den.example.test", authToken: "token-a", activeOrgId: "org_a" };
  expect(resolveDenTelemetryIngestUrl(own)).toBe("https://den.example.test/v1/telemetry/ingest");
  distribution = OPENWORK_DISTRIBUTION;
});

test("a branded build on its own organization server sends no telemetry", async () => {
  distribution = brandedEnterprise;
  settings = { baseUrl: "https://console.acme.test", authToken: "token-c", activeOrgId: "org_c" };
  expect(resolveDenTelemetryIngestUrl(settings)).toBeNull();
  expect(telemetryContextKey(settings)).toBeNull();
  sent.length = 0;
  for (let index = 0; index < 60; index += 1) trackTelemetryEvent("session.active", { sessionId: `acme-${index}` });
  await Promise.resolve();
  expect(sent).toEqual([]);
  distribution = OPENWORK_DISTRIBUTION;
});
