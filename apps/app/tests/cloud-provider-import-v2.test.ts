import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { initializeDenBootstrapConfig, setDenBootstrapConfig, writeDenSettings } from "../src/app/lib/den";
import { createOpenworkServerClient } from "../src/app/lib/openwork-server";
import { createClientV2 } from "../src/app/lib/opencode-v2-adapter";
import { createProviderAuthStore, forgetDeliveredDenSession } from "../src/react-app/domains/connections/provider-auth/store";
import { getReactQueryClient } from "../src/react-app/infra/query-client";

beforeEach(async () => {
  forgetDeliveredDenSession();
  GlobalRegistrator.register({ url: "http://localhost:5173/" });
  await initializeDenBootstrapConfig();
  await setDenBootstrapConfig({ baseUrl: "https://den.example.test", apiBaseUrl: "https://den.example.test" });
  writeDenSettings({ baseUrl: "https://den.example.test", apiBaseUrl: "https://den.example.test", authToken: "fixture-session", activeOrgId: "org-fixture" }, { persistBootstrap: false });
});
afterEach(async () => {
  getReactQueryClient().clear();
  await GlobalRegistrator.unregister();
});

const connection = {
  llmProvider: {
    id: "lpr_fixture",
    providerId: "fixture",
    name: "Fixture models",
    source: "custom",
    hasApiKey: true,
    providerConfig: { npm: "@ai-sdk/openai-compatible", env: ["FIXTURE_API_KEY"], options: { baseURL: "http://127.0.0.1:9/v1" } },
    models: [{ id: "fixture-large", name: "Fixture Large", config: {} }],
    apiKey: "org-key",
  },
};

test("importing an organization provider on the v2 engine stores its key once, through the server, never with the v1 auth route", async () => {
  const requests: { method: string; path: string; body: string }[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new URL(request.url).pathname;
    requests.push({ method: request.method, path, body: request.method === "GET" ? "" : await request.clone().text() });
    if (path.endsWith("/v1/llm-providers/lpr_fixture/connect")) return Response.json(connection);
    if (path.endsWith("/opencode-config")) return Response.json({ opencode: {}, openwork: {} });
    if (path.endsWith("/api/info")) return Response.json({ version: "2.0.0", pid: 1 });
    if (path.endsWith("/api/model")) return Response.json([]);
    if (path.endsWith("/api/provider")) return Response.json([]);
    return Response.json({ ok: true, items: [] });
  });
  const server = createOpenworkServerClient({ baseUrl: "http://localhost:8787", hostToken: "fixture-host" });
  const client = createClientV2("http://localhost:8787/opencode2", "/workspace", {});
  const store = createProviderAuthStore({
    client: () => client, providers: () => [], providerDefaults: () => ({}), providerConnectedIds: () => [], disabledProviders: () => [],
    checkDesktopAppRestriction: () => false,
    selectedWorkspaceDisplay: () => ({ id: "workspace", name: "Workspace", path: "/workspace", preset: "default", workspaceType: "local" }),
    providerBaseUrl: () => "http://localhost:8787/opencode2", selectedWorkspaceRoot: () => "/workspace", runtimeWorkspaceId: () => "workspace",
    openworkServer: { getSnapshot: () => ({ openworkServerStatus: "connected", openworkServerClient: server, openworkServerCapabilities: { providerSync: true }, openworkServerAuth: { hostToken: "fixture-host" } }) },
    setProviders: () => {}, setProviderDefaults: () => {}, setProviderConnectedIds: () => {}, setDisabledProviders: () => {}, markOpencodeConfigReloadRequired: () => {},
  });
  try {
    await store.connectCloudProvider("lpr_fixture");
    expect(requests.some((request) => request.path.endsWith("/v1/llm-providers/lpr_fixture/connect"))).toBe(true);
    expect(requests.filter((request) => /\/auth\//.test(request.path) && request.method === "PUT")).toEqual([]);
    expect(requests.filter((request) => request.method === "PUT" && request.path === "/env" && request.body.includes("FIXTURE_API_KEY"))).toHaveLength(1);
  } finally {
    store.dispose();
    fetch.mockRestore();
  }
});
