import { BridgeError } from "./errors.ts";
import type { AdapterId, ClaudeMessagesOptions, ResolvedModel } from "./types.ts";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

const choices = {
  thinking_mismatch: ["drop_block", "error", "upstream_default"],
  tool_updates: ["top_level", "inline"],
  effort_updates: ["top_level", "per_message"],
  system_updates: ["reminder", "native"],
} satisfies { [K in keyof ClaudeMessagesOptions]: ClaudeMessagesOptions[K][] };

/** Validate bridge-owned settings; native options stay open to upstream extensions. */
export function validateAdapterConfig(value: unknown, location: string, adapter?: AdapterId): void {
  if (value === undefined) return;
  function fail(message: string): never {
    throw new BridgeError(`Invalid configuration: ${location}.adapters: ${message}`);
  }
  if (!object(value)) fail("must be an object");
  for (const [name, settings] of Object.entries(value)) {
    if (name !== "claude-messages") fail(`unknown adapter settings ${name}`);
    if (adapter !== undefined && name !== adapter) fail(`${name} does not match the model adapter ${adapter}`);
    if (!object(settings)) fail(`${name} must be an object`);
    for (const [field, value] of Object.entries(settings)) {
      if (!Object.hasOwn(choices, field)) fail(`unknown ${name} setting ${field}`);
      const allowed: string[] = choices[field as keyof ClaudeMessagesOptions];
      if (value !== undefined && !allowed.includes(value as string)) {
        const list = allowed.length === 2 ? allowed.join(" or ") : allowed.slice(0, -1).join(", ") + ", or " + allowed.at(-1);
        fail(`${name}.${field} must be ${list}`);
      }
    }
  }
}

/** Model leaves override connection leaves; neither is part of state provenance. */
export function resolveClaudeOptions(route: Pick<ResolvedModel, "upstream" | "config">): ClaudeMessagesOptions {
  const upstream = route.upstream.adapters?.["claude-messages"];
  const model = route.config.adapters?.["claude-messages"];
  return {
    thinking_mismatch: model?.thinking_mismatch ?? upstream?.thinking_mismatch ?? "drop_block",
    tool_updates: model?.tool_updates ?? upstream?.tool_updates ?? "top_level",
    effort_updates: model?.effort_updates ?? upstream?.effort_updates ??
      (route.upstream.gateway === "magpie" ? "top_level" : "per_message"),
    system_updates: model?.system_updates ?? upstream?.system_updates ?? "reminder",
  };
}
