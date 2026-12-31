import { isDeepStrictEqual } from "node:util";
import { isOpaqueStateItem, prepareHistory } from "../history.ts";
import { BridgeError } from "../errors.ts";
import { buildToolSet, mapSchema, normalizeToolDeclarations, toolInventory, type ToolEntry } from "../tools.ts";
import type { ResolvedModel, ResponsesRequest } from "../types.ts";

type Item = Record<string, any>;

/** Translate OpenAPI nullable to the null unions used by Claude constrained decoding. */
export function claudeStrictSchema(schema: unknown): unknown {
  return mapSchema(schema, node => {
    if (typeof node.nullable !== "boolean") return node;
    const { nullable, ...base } = node;
    if (!nullable || base.type === "null") return base;
    if (typeof base.type === "string" && !["enum", "const", "allOf", "oneOf", "anyOf", "$ref", "not"].some(k => k in base)) {
      return { ...base, type: [base.type, "null"] };
    }
    return { anyOf: [base, { type: "null" }] };
  });
}

function definition(tool: ToolEntry) {
  return {
    name: tool.flatName, description: tool.description, input_schema: tool.strict ? claudeStrictSchema(tool.parameters) : tool.parameters,
    ...(tool.strict === undefined ? {} : { strict: tool.strict }),
  };
}

/** Use the final tool table for calls, but keep historical definitions at their original turns. */
export function claudeToolPlan(request: ResponsesRequest, route: ResolvedModel, allowInline: boolean) {
  const standard = route.profile.model_info.use_responses_lite === false;
  const updates = new Map<Item, Item[]>();
  if (!allowInline || standard) {
    const normalized = normalizeToolDeclarations(request, standard);
    const tools = buildToolSet(normalized.tools);
    const history = prepareHistory(normalized.input, route);
    return { tools, history, updates, definitions: tools.entries.map(definition) };
  }

  // Everything available before the first assistant response belongs in the stable prefix.
  const history = prepareHistory(request.input, route);
  const { tools, append } = toolInventory(request.tools);
  const boundary = history.findIndex(item => item.role === "assistant" || isOpaqueStateItem(item) ||
    ["bridge_reasoning", "function_call", "custom_tool_call"].includes(item.type));
  const split = boundary < 0 ? history.length : boundary;
  const declarations = (item: Item) => {
    if (!Array.isArray(item.tools)) throw new BridgeError("additional_tools requires a tools array.");
    return item.tools;
  };
  for (let i = 0; i < split; i++) {
    if (history[i].type === "additional_tools") append(declarations(history[i]));
  }
  const definitions = tools.entries.map(definition);
  const current = new Map(definitions.map(d => [d.name, d]));
  for (let i = split; i < history.length; i++) {
    const item = history[i];
    if (item.type !== "additional_tools") continue;
    const blocks = [];
    for (const entry of append(declarations(item))) {
      const next = definition(entry);
      if (isDeepStrictEqual(current.get(next.name), next)) continue;
      current.set(next.name, next);
      blocks.push({ type: "tool_addition", tool: { type: "tool_definition", definition: next } });
    }
    if (blocks.length) updates.set(item, blocks);
  }
  return { tools, history, updates, definitions };
}
