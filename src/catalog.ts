import { modelProfile } from "./profiles.ts";
import { BridgeError } from "./errors.ts";
import type { BridgeConfig } from "./types.ts";

function exposedModels(config: BridgeConfig) {
  return Object.entries(config.models).filter(([, model]) => model.expose !== false);
}

/** Serve client-exposed aliases, using their own reviewed client behavior. */
export function buildCatalog(config: BridgeConfig): { models: Record<string, any>[] } {
  return { models: exposedModels(config).map(([slug, model], priority) => ({
    ...modelProfile(model, config.upstreams[model.upstream]).model_info,
    slug, display_name: slug, priority, visibility: model.visibility ?? "list", supported_in_api: true,
  })) };
}

export function configSnippet(config: BridgeConfig, catalogPath?: string): string {
  const first = exposedModels(config).find(([, model]) => model.visibility !== "hide")?.[0];
  if (first === undefined) throw new BridgeError("config-snippet requires at least one model with expose enabled and visibility list");
  const host = ["0.0.0.0", "::"].includes(config.host ?? "") ? "127.0.0.1" : config.host ?? "127.0.0.1";
  const authority = host.includes(":") ? `[${host}]` : host;
  const baseUrl = `http://${authority}:${config.port ?? 8787}/v1`;
  const lines = [
    `model = ${JSON.stringify(first)}`, 'model_provider = "bridge"',
    ...(catalogPath ? [`model_catalog_json = ${JSON.stringify(catalogPath)}`] : []),
    `web_search = "${config.web_search ? "live" : "disabled"}"`, "", "[features]", `image_generation = ${!!config.image_generation}`, "",
    // Outside the reserved "collaboration" namespace, codeks sends multi-agent task messages as plaintext.
    "[features.multi_agent_v2]", 'tool_namespace = "agents"', "",
    "[model_providers.bridge]", 'name = "Local bridge"',
    `base_url = ${JSON.stringify(baseUrl)}`, 'wire_api = "responses"',
    // Codex exposes the native image tool only with a local ChatGPT login.
    `requires_openai_auth = ${!!config.image_generation}`,
  ];
  if (!catalogPath) lines.push(`model_catalog_url = ${JSON.stringify(`${baseUrl}/models`)}`);
  if (config.web_search) lines.push("supports_standalone_web_search = true");
  if (config.token_env) lines.push(`env_key = ${JSON.stringify(config.token_env)}`);
  // Keep local subscription credentials out of bridge requests; this bearer
  // also enables API-key catalog discovery on loopback.
  else if (!catalogPath || config.image_generation) lines.push('experimental_bearer_token = "codeks-bridge-local"');
  lines.push("", "[model_providers.bridge.capabilities]", 'remote_compaction = "v2"', "");
  return lines.join("\n");
}
