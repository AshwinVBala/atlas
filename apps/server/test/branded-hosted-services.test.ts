import assert from "node:assert/strict";
import test from "node:test";
import { readRelaySettings } from "../src/free-auto/settings.js";
import { resolveOpencodeModelsEnv } from "../src/opencode-models-url.js";
import { buildOpenworkRuntimeConfigObjectFromSnapshot } from "../src/openwork-runtime-config.js";

const branded: NodeJS.ProcessEnv = { OPENWORK_PRODUCT_NAME: "Acme Agent" };

test("OpenWork Free is offered only by the unbranded build", () => {
  assert.equal(readRelaySettings({}).disabledByEnvironment, false);
  assert.equal(readRelaySettings(branded).disabledByEnvironment, true);
});

test("a branded build never points the engine at OpenWork's model catalog", async () => {
  assert.deepEqual(await resolveOpencodeModelsEnv({ env: {} }), { OPENCODE_MODELS_URL: "https://models.openworklabs.com/" });
  assert.deepEqual(await resolveOpencodeModelsEnv({ env: branded }), { OPENCODE_DISABLE_MODELS_FETCH: "1" });
  assert.deepEqual(
    await resolveOpencodeModelsEnv({ env: { ...branded, OPENCODE_MODELS_URL: "http://127.0.0.1:9/models" } }),
    { OPENCODE_MODELS_URL: "http://127.0.0.1:9/models" },
  );
});

function defaultAgent(config: Record<string, unknown>): { description: string; prompt: string } {
  const agent = config.agent;
  assert.ok(agent && typeof agent === "object" && "openwork" in agent);
  const entry = agent.openwork;
  assert.ok(entry && typeof entry === "object" && "description" in entry && "prompt" in entry);
  assert.ok(typeof entry.description === "string" && typeof entry.prompt === "string");
  return { description: entry.description, prompt: entry.prompt };
}

test("the engine's default agent is named after the product", () => {
  const stock = defaultAgent(buildOpenworkRuntimeConfigObjectFromSnapshot({}));
  assert.equal(stock.description, "OpenWork default agent");
  assert.match(stock.prompt, /^You are OpenWork\./);
  const acme = defaultAgent(buildOpenworkRuntimeConfigObjectFromSnapshot({}, "Acme Agent"));
  assert.equal(acme.description, "Acme Agent default agent");
  assert.match(acme.prompt, /^You are Acme Agent\./);
  assert.doesNotMatch(acme.prompt, /You are OpenWork/);
});
