import { openworkHostedServicesOffered } from "./hosted-services.js";
import { loopbackFetch } from "./server-fetch.js";

const LOCAL_MODELS_URL = "http://localhost:8791/models";
const PRODUCTION_MODELS_URL = "https://models.openworklabs.com/";

type ResolveOpencodeModelsUrlOptions = {
  env?: NodeJS.ProcessEnv;
  fetchModels?: (input: string, init?: RequestInit) => Promise<{ ok: boolean }>;
};

export async function resolveOpencodeModelsUrl(
  options: ResolveOpencodeModelsUrlOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const override = env.OPENCODE_MODELS_URL?.trim();
  if (override) return override;
  if (env.OPENWORK_DEV_MODE !== "1") return PRODUCTION_MODELS_URL;

  try {
    const response = await (options.fetchModels ?? loopbackFetch)(`${LOCAL_MODELS_URL}/api.json`, {
      signal: AbortSignal.timeout(1_000),
    });
    if (response.ok) return LOCAL_MODELS_URL;
  } catch {
  }

  return PRODUCTION_MODELS_URL;
}

export async function resolveOpencodeModelsEnv(
  options: ResolveOpencodeModelsUrlOptions = {},
): Promise<{ OPENCODE_MODELS_URL: string } | { OPENCODE_DISABLE_MODELS_FETCH: "1" }> {
  const env = options.env ?? process.env;
  if (!env.OPENCODE_MODELS_URL?.trim() && !openworkHostedServicesOffered(env)) return { OPENCODE_DISABLE_MODELS_FETCH: "1" };
  return { OPENCODE_MODELS_URL: await resolveOpencodeModelsUrl(options) };
}
