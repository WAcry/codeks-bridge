import { normalizeToolDeclarations } from "../tools.ts";
import type { ResponsesRequest } from "../types.ts";

/** Retain native schemas, grammars, hosted tools and namespace siblings across Lite updates. */
function mergeDeclarations(declarations: any[]): any[] {
  const tools: any[] = [];
  const namespaces = new Map<string, number>();
  const slots = new Map<string, { list: any[]; index: number }>();
  function add(list: any[], namespace: string, tool: any): void {
    const key = typeof tool?.name === "string" ? JSON.stringify([namespace || "functions", tool.name])
      : list === tools && ["web_search", "image_generation"].includes(tool?.type) ? tool.type : undefined;
    if (key !== undefined) {
      const previous = slots.get(key);
      if (previous) {
        previous.list[previous.index] = tool;
        return;
      }
      slots.set(key, { list, index: list.length });
    }
    list.push(tool);
  }
  for (const tool of declarations) {
    if (tool?.type !== "namespace" || typeof tool.name !== "string" || !Array.isArray(tool.tools)) {
      add(tools, "functions", tool);
      continue;
    }
    const index = namespaces.get(tool.name) ?? tools.length;
    const previous = tools[index];
    const members = previous?.tools ?? [];
    for (const member of tool.tools) add(members, tool.name, member);
    if (!members.length && tool.tools.length) continue;
    namespaces.set(tool.name, index);
    tools[index] = { ...previous, ...tool, tools: members };
  }
  return tools;
}

/** A non-Lite executor may receive an older window, delegated compaction or handoff. */
export function standardResponsesRequest(request: ResponsesRequest, sourceLite = false): ResponsesRequest {
  if (request.reasoning?.context === "all_turns") {
    const { context: _context, ...reasoning } = request.reasoning;
    request = { ...request, reasoning };
  }
  if (!Array.isArray(request.input) || !request.input.some(item => item?.type === "additional_tools")) return request;
  const normalized = normalizeToolDeclarations(request, !sourceLite);
  // Standard Responses already carries the current full inventory, even when it is empty.
  return { ...normalized, tools: !sourceLite && request.tools !== undefined ? request.tools : mergeDeclarations(normalized.tools!) };
}
