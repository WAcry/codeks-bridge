// Tool definitions for upstreams that only know plain functions.
//
// codeks sends three kinds of client tools: `function`, `custom` (freeform
// input, optionally constrained by a Lark or regex grammar) and `namespace`
// (a group of functions). The shared Messages/Chat mapping uses names matching
// [a-zA-Z0-9_-]{1,64}, the smaller Chat limit. See docs/tools.md.

import { createHash } from "node:crypto";
import { BridgeError } from "./errors.ts";
import type { ResponsesRequest } from "./types.ts";

export const MAX_TOOL_NAME = 64;

export interface ToolEntry {
  /** Name sent to the upstream. */
  flatName: string;
  kind: "function" | "custom";
  name: string;
  namespace?: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface ToolSet {
  entries: ToolEntry[];
  /** Upstream name -> tool. */
  byFlat: Map<string, ToolEntry>;
  /** Upstream name for a call found in history. */
  flatFor(namespace: string | undefined, name: string): string;
  /** Looks up the original identity, including codeks' default namespace. */
  get(namespace: string | undefined, name: string): ToolEntry | undefined;
  /** Exact declared name first, otherwise all matching original-name aliases. */
  candidates(name: string): readonly ToolEntry[];
  /** Resolves only an exact name or an unambiguous alias. */
  resolve(name: string): ToolEntry | undefined;
}

function sanitize(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned === "" ? "tool" : cleaned;
}

function shorten(name: string, limit: number): string {
  if (name.length <= limit) return name;
  // Same idea as codeks for long MCP tool names: keep a readable prefix and
  // add a short hash so that different long names stay different.
  const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, limit - 9)}_${hash}`;
}

/** Joins a namespace and a tool name the way codeks names MCP tools. */
export function baseFlatName(namespace: string | undefined, name: string): string {
  let joined = name;
  if (namespace) joined = namespace.endsWith("_") ? `${namespace}${name}` : `${namespace}__${name}`;
  return shorten(sanitize(joined), MAX_TOOL_NAME);
}

function identity(namespace: string | undefined, name: string): string {
  return `${namespace === "functions" ? "" : namespace ?? ""}\u0000${name}`;
}

/** Extracts Lite declarations for APIs whose tools live outside the conversation. */
export function normalizeToolDeclarations(request: ResponsesRequest, preferFullInventory = false): ResponsesRequest {
  if (!Array.isArray(request.input)) return request;
  const tools = [...(request.tools ?? [])];
  const input = request.input.filter((item) => {
    if (item?.type !== "additional_tools") return true;
    if (!Array.isArray(item.tools)) throw new BridgeError("additional_tools requires a tools array.");
    // Standard Responses may carry old Lite history alongside a current inventory, even an empty one.
    if (!preferFullInventory || request.tools === undefined) tools.push(...item.tools);
    return false;
  });
  return { ...request, input, tools };
}

const SCHEMA_CHILD_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const SCHEMA_CHILD_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const SCHEMA_CHILD_ONE = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames"];

/** Visit only schema positions, never property names, examples, enum or const values. */
export function mapSchema(schema: unknown, transform: (node: Record<string, unknown>) => unknown): unknown {
  const visit = (child: unknown): unknown => mapSchema(child, transform);
  if (Array.isArray(schema)) return schema.map(visit);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = { ...schema };
  for (const [key, value] of Object.entries(out)) {
    if (SCHEMA_CHILD_MAPS.includes(key) && value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v)]));
    } else if (SCHEMA_CHILD_LISTS.includes(key) && Array.isArray(value)) {
      out[key] = value.map(visit);
    } else if (SCHEMA_CHILD_ONE.includes(key)) {
      out[key] = visit(value);
    }
  }
  return transform(out);
}

/** Removes keywords that only the OpenAI Responses API understands. */
export function cleanSchema(schema: unknown): unknown {
  return mapSchema(schema, node => {
    if (typeof node.encrypted === "boolean") delete node.encrypted;
    return node;
  });
}

function objectSchema(parameters: unknown): Record<string, unknown> {
  if (parameters == null) return { type: "object", properties: {} };
  const cleaned = cleanSchema(parameters);
  if (cleaned && typeof cleaned === "object" && !Array.isArray(cleaned)) {
    return { type: "object", ...cleaned };
  }
  throw new BridgeError("Function tool parameters must be a JSON Schema object.");
}

/** Describes a custom tool's input format in words, for function-only upstreams. */
export function customToolDescription(description: string, format: any): string {
  const parts = [description.trim()];
  parts.push("Pass the whole tool input as the string field `input`.");
  if (format && format.type === "grammar" && typeof format.definition === "string") {
    const syntax = String(format.syntax ?? "lark");
    if (syntax === "regex") {
      parts.push(`The \`input\` string must match this regular expression:\n\n\`\`\`\n${format.definition}\n\`\`\``);
    } else {
      parts.push(`The \`input\` string must match this ${syntax === "lark" ? "Lark" : syntax} grammar:\n\n\`\`\`${syntax}\n${format.definition}\n\`\`\``);
    }
  }
  return parts.filter((p) => p !== "").join("\n\n");
}

const CUSTOM_PARAMETERS = {
  type: "object",
  properties: { input: { type: "string", description: "The raw tool input." } },
  required: ["input"],
  additionalProperties: false,
};

export function buildToolSet(tools: unknown[] | undefined): ToolSet {
  return toolInventory(tools).tools;
}

/** Apply declaration batches in order. Snapshot changed entries before appending another batch. */
export function toolInventory(tools: unknown[] | undefined) {
  const entries: ToolEntry[] = [];
  const byFlat = new Map<string, ToolEntry>();
  const byIdentity = new Map<string, ToolEntry>();
  let changed: Set<ToolEntry> | undefined;

  const add = (entry: Omit<ToolEntry, "flatName">): void => {
    const id = identity(entry.namespace, entry.name);
    const previous = byIdentity.get(id);
    if (previous) {
      // Lite updates contain only changed members. Replace that definition
      // without losing siblings or changing its established upstream name.
      Object.assign(previous, entry);
      if (entry.strict === undefined) delete previous.strict;
      changed?.add(previous);
      return;
    }
    let flatName = baseFlatName(entry.namespace, entry.name);
    // Add a suffix only when two different tools would get the same name.
    for (let n = 2; byFlat.has(flatName); n++) {
      const suffix = `_${n}`;
      flatName = baseFlatName(entry.namespace, entry.name).slice(0, MAX_TOOL_NAME - suffix.length) + suffix;
    }
    const full = { ...entry, flatName };
    entries.push(full);
    byFlat.set(flatName, full);
    byIdentity.set(id, full);
    changed?.add(full);
  };

  const visit = (tool: any, namespace: string | undefined): void => {
    if (!tool || typeof tool !== "object") return;
    if (tool.type === "function") {
      add({
        kind: "function",
        name: String(tool.name),
        namespace,
        description: String(tool.description ?? ""),
        parameters: objectSchema(tool.parameters),
        ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
      });
    } else if (tool.type === "custom") {
      add({
        kind: "custom",
        name: String(tool.name),
        namespace,
        description: customToolDescription(String(tool.description ?? ""), tool.format),
        parameters: CUSTOM_PARAMETERS,
      });
    } else if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      for (const inner of tool.tools) visit(inner, String(tool.name));
    }
    // Hosted tools (web_search, image_generation, tool_search, ...) have no
    // equivalent on these upstreams and are left out.
  };
  for (const declaration of tools ?? []) visit(declaration, undefined);

  const candidates = (name: string): ToolEntry[] => {
    const exact = byFlat.get(name);
    if (exact) return [exact];
    // Read the current definitions so Lite updates cannot leave stale aliases.
    // Do not split or guess names: punctuation and namespaces may overlap.
    return entries.filter((entry) => {
      const namespace = entry.namespace || "functions";
      return name === entry.name || name === `${namespace}.${entry.name}` ||
        name === `${namespace}__${entry.name}`;
    });
  };

  const inventory: ToolSet = {
    entries,
    byFlat,
    flatFor(namespace, name) {
      return byIdentity.get(identity(namespace, name))?.flatName ?? baseFlatName(namespace, name);
    },
    get(namespace, name) {
      return byIdentity.get(identity(namespace, name));
    },
    candidates,
    resolve(name) {
      const matches = candidates(name);
      return matches.length === 1 ? matches[0] : undefined;
    },
  };
  return {
    tools: inventory,
    append(declarations: unknown[]) {
      changed = new Set();
      for (const declaration of declarations) visit(declaration, undefined);
      return changed;
    },
  };
}

/** Upstream tool call ids must match [a-zA-Z0-9_-]{1,64} on some APIs. */
export function safeCallId(id: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return id;
  const hash = createHash("sha1").update(id).digest("hex").slice(0, 8);
  return `${sanitize(id).slice(0, 55)}_${hash}`;
}
