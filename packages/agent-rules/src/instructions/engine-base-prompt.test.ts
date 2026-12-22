import assert from "node:assert/strict";
import test from "node:test";
import { engineHostIdentity, nameOpenWork } from "./engine-base-prompt.ts";

const engineOpening = "You are an AI agent running in OpenCode, a coding agent harness. Help the user accomplish their goals.";

test("the engine's opening line names OpenWork by default", () => {
  const system = [{ type: "text", text: engineOpening }];
  nameOpenWork(system);
  assert.equal(system[0]?.text, "You are an AI agent running in OpenWork, an app for everyday work built on the OpenCode engine. Help the user accomplish their goals.");
});

test("a branded build names its own product", () => {
  const system = [{ type: "text", text: engineOpening }];
  nameOpenWork(system, "Seyali Agent");
  assert.equal(system[0]?.text, "You are an AI agent running in Seyali Agent, an app for everyday work built on the OpenCode engine. Help the user accomplish their goals.");
  assert.doesNotMatch(system[0]?.text ?? "", /OpenWork/);
});

test("a blank product name falls back to OpenWork", () => {
  assert.equal(engineHostIdentity("  "), engineHostIdentity());
});

test("an agent's own prompt is left alone", () => {
  const system = [{ type: "text", text: "You are a reviewer." }];
  nameOpenWork(system, "Seyali Agent");
  assert.equal(system[0]?.text, "You are a reviewer.");
});
