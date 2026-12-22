const ENGINE_IDENTITY = "You are an AI agent running in OpenCode, a coding agent harness.";
export const DEFAULT_PRODUCT_NAME = "OpenWork";

export function engineHostIdentity(productName = DEFAULT_PRODUCT_NAME): string {
  return `You are an AI agent running in ${productName.trim() || DEFAULT_PRODUCT_NAME}, an app for everyday work built on the OpenCode engine.`;
}

export function nameOpenWork(system: unknown, productName = DEFAULT_PRODUCT_NAME): void {
  if (!Array.isArray(system)) return;
  const [first] = system;
  if (typeof first !== "object" || first === null || !("text" in first) || typeof first.text !== "string") return;
  if (first.text.startsWith(ENGINE_IDENTITY)) first.text = `${engineHostIdentity(productName)}${first.text.slice(ENGINE_IDENTITY.length)}`;
}
