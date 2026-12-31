import { copyJson } from "./json.ts";
import { readFileSync } from "node:fs";
import { BridgeError } from "./errors.ts";
import type { AdapterId } from "./types.ts";

export interface CatalogEntry {
  source:
    | { repository: string; tag: string; commit: string; path: string; model: string }
    | { endpoint: string; client_version: string; retrieved: string; model: string };
  adjustments: string[];
  adapter: AdapterId;
  effort_map?: Record<string, string>;
  max_output_tokens?: number;
  model: Record<string, any>;
}

export const catalogKeys = [
  "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra",
  "gpt-6-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  "codex-auto-review", "gpt-reserve",
  "claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6",
  "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "deepseek-flash",
  "gemini-3.8-flash", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "gemini-helium",
] as const;

const entries = new Map<string, CatalogEntry>(catalogKeys.map(key => [
  key, JSON.parse(readFileSync(new URL(`../catalog/${key}.json`, import.meta.url), "utf8")) as CatalogEntry,
]));

function reviewedEntry(key: string): CatalogEntry {
  const entry = entries.get(key);
  if (!entry) throw new BridgeError(`Unknown catalog model: ${key}`);
  return entry;
}

export function catalogAdapter(key: string): AdapterId {
  return reviewedEntry(key).adapter;
}

/** Each alias gets its own copy of the reviewed entry. */
export function getCatalogEntry(key: string): CatalogEntry {
  return copyJson(reviewedEntry(key));
}
