import { encodeReasoning } from "../carrier.ts";
import { resolveClaudeOptions } from "../adapter-options.ts";
import { adaptEffortUpdates } from "../effort-updates.ts";
import { BridgeError, upstreamError } from "../errors.ts";
import { isOpaqueStateItem } from "../history.ts";
import { reasoningEffort, reasoningSummaryRequested } from "../profiles.ts";
import { parseJsonSse } from "../sse.ts";
import { safeCallId } from "../tools.ts";
import { claudeStrictSchema, claudeToolPlan } from "./claude-tools.ts";
import type { ToolSet } from "../tools.ts";
import type { Backend, BackendContext } from "../types.ts";
import { upstreamFetch } from "../upstream.ts";
import { prepareToolCall, toolCallForReplay, toolResultForReplay, writeToolCall } from "../tool-calls.ts";

type Block = Record<string, any>;
interface Message { role: "user" | "assistant" | "system"; content: Block[]; output_config?: { effort: string } }
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";
const PER_MESSAGE_EFFORT_BETA = "mid-conversation-output-config-2026-07-01";
const INLINE_TOOLS_BETA = "inline-tools-2026-09-15";

function contentBlocks(content: unknown): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) throw new BridgeError("Messages content must be text or an array.");
  return content.flatMap((part: any): Block[] => {
    if (["input_text", "output_text", "text"].includes(part.type)) {
      return part.text ? [{ type: "text", text: part.text }] : [];
    }
    if (part.type === "input_image" || part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof url !== "string") throw new BridgeError("An image needs an image_url.");
      const data = /^data:(image\/(?:jpeg|png|gif|webp));base64,([\s\S]+)$/.exec(url);
      if (data) return [{ type: "image", source: { type: "base64", media_type: data[1], data: data[2] } }];
      if (/^https?:\/\//.test(url)) return [{ type: "image", source: { type: "url", url } }];
      throw new BridgeError("Messages images must use an HTTP URL or a JPEG, PNG, GIF, or WebP base64 data URL.");
    }
    if (part.type === "refusal") return [{ type: "text", text: String(part.refusal ?? "") }];
    throw new BridgeError(`Unsupported Messages content type: ${String(part.type)}.`);
  });
}

function parseArguments(value: unknown): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = typeof value === "string" ? JSON.parse(value) : value; }
  catch { throw new BridgeError("A tool call contains invalid JSON arguments."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BridgeError("Messages tool arguments must be an object.");
  }
  return parsed as Record<string, unknown>;
}

function toolChoice(value: any, tools: ToolSet): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (value === "auto") return { type: "auto" };
  if (value === "none") return { type: "none" };
  if (value === "required") return { type: "any" };
  if (value && ["function", "custom"].includes(value.type) && typeof value.name === "string") {
    const selected = tools.get(value.namespace, value.name);
    if (!selected || selected.kind !== value.type) {
      throw new BridgeError("The selected tool is not available on the Messages backend.");
    }
    return { type: "tool", name: selected.flatName };
  }
  throw new BridgeError("Unsupported Messages tool_choice.");
}

/** Convert only request-owned copies; stored history remains unchanged. */
export function buildAnthropicRequest(context: BackendContext): {
  body: Record<string, any>;
  tools: ToolSet;
  betas: string[];
  continuationBefore?: string;
} {
  const { route } = context;
  const thinking = (route.config.options?.thinking ?? route.upstream.options?.thinking) as { type?: string } | undefined;
  const thinkingType = thinking?.type ?? (reasoningEffort(route, context.request.reasoning?.effort) === "none" ? "disabled" : "adaptive");
  // "none" switches thinking mode and cannot be carried by a per-message output_config.
  const updatesDisableThinking = Array.isArray(context.request.input) && context.request.input.some(item =>
    item?.type === "configuration_update" && typeof item.reasoning?.effort === "string" && reasoningEffort(route, item.reasoning.effort) === "none"
  );
  const settings = resolveClaudeOptions(route);
  const nativePerMessage = settings.effort_updates === "per_message" &&
    thinkingType !== "between_tools" && thinkingType !== "disabled" && !updatesDisableThinking;
  const request = adaptEffortUpdates(
    context.request, route.profile.model_info.supports_reasoning_effort_updates, nativePerMessage,
  );
  const { tools, definitions, history, updates } = claudeToolPlan(request, route, settings.tool_updates === "inline");
  const system: Block[] = request.instructions ? [{ type: "text", text: request.instructions }] : [];
  const messages: Message[] = [];
  const needsContinuation = (tail: Message | undefined) =>
    tail?.role === "assistant" && !tail.content.some(block => block.type === "tool_use");
  // Content-bearing system messages must follow the complete user/tool-result turn.
  // Keep effort-only changes in their own positions, even when adjacent to these blocks.
  let pending: Block[] = [];
  const flushUpdates = () => {
    if (!pending.length) return;
    const tail = messages.findLast(m => m.role !== "system");
    // A resumed response starting with text or a tool has no reasoning carrier
    // for its Continue boundary. Rebuild it on replay before the pending update.
    if (needsContinuation(tail)) {
      messages.push({ role: "user", content: [{ type: "text", text: "Continue." }] });
    } else if (tail?.role !== "user") {
      throw new BridgeError("Messages tool or system updates require a preceding user turn or tool result.");
    }
    messages.push({ role: "system", content: pending });
    pending = [];
  };
  const append = (role: "user" | "assistant", blocks: Block[]) => {
    if (!blocks.length) return;
    if (role === "assistant") flushUpdates();
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  for (const item of history) {
    if (item.type === "additional_tools") {
      pending.push(...(updates.get(item) ?? []));
    } else if (isOpaqueStateItem(item)) {
      // Keep unknown state opaque. The endpoint decides whether it accepts it.
      append("assistant", [item]);
    } else if (item.type === "configuration_update") {
      if (typeof item.reasoning?.effort !== "string" || item.text !== undefined) {
        throw new BridgeError("Messages configuration updates support only reasoning.effort.");
      }
      messages.push({ role: "system", content: [], output_config: { effort: reasoningEffort(route, item.reasoning.effort) } });
    } else if (item.type === "bridge_reasoning") {
      const block = item.state.data;
      if (!block || !["thinking", "redacted_thinking"].includes(block.type)) {
        throw new BridgeError("Invalid Messages reasoning carrier.");
      }
      const continuation = item.state.continuation_before;
      if (continuation !== undefined) {
        if (typeof continuation !== "string" || !continuation.length) {
          throw new BridgeError("Invalid Messages reasoning continuation boundary.");
        }
        append("user", [{ type: "text", text: continuation }]);
      }
      append("assistant", [block]);
    } else if (item.type === "function_call" || item.type === "custom_tool_call") {
      const wire = toolCallForReplay(item, tools);
      append("assistant", [{
        type: "tool_use", id: safeCallId(wire.id), name: wire.name,
        input: item.type === "custom_tool_call" ? { input: item.input } : parseArguments(item.arguments),
      }]);
    } else if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      const result = toolResultForReplay(item);
      const content = contentBlocks(result.output);
      append("user", [{ type: "tool_result", tool_use_id: safeCallId(result.id),
        ...(result.isError ? { is_error: true } : {}), ...(content.length ? { content } : {}) }]);
    } else if (item.type === "message" || item.role) {
      const blocks = contentBlocks(item.content);
      if (item.role === "developer" || item.role === "system") {
        if (blocks.some((block) => block.type !== "text")) throw new BridgeError("System messages must contain text.");
        if (!messages.length) system.push(...blocks);
        else if (settings.system_updates === "native") pending.push(...blocks);
        // Keep reminders in order without rewriting a signed assistant prefix
        // or moving new instructions to the beginning.
        else append("user", [{ type: "text", text: `<system-reminder>\n${blocks.map((block) => block.text).join("\n\n")}\n</system-reminder>` }]);
      } else if (item.role === "assistant" || item.role === "user") {
        append(item.role, blocks);
      } else throw new BridgeError(`Unsupported Messages role: ${String(item.role)}.`);
    } else throw new BridgeError(`Unsupported Messages history item: ${String(item.type)}.`);
  }
  // A failed response can leave a complete thinking/text item in codeks history.
  // Claude requires a user boundary to resume. Do not mask a missing tool result.
  const tail = messages.findLast(message => message.role !== "system");
  const continuationBefore = needsContinuation(tail) ? "Continue." : undefined;
  if (continuationBefore) append("user", [{ type: "text", text: continuationBefore }]);
  flushUpdates();
  // Keep stable prefixes at 1h. The one-off compaction suffix uses 5m.
  const cache = (block: Block | undefined, ttl: "1h" | "5m" = "1h") => {
    if (block) block.cache_control = { type: "ephemeral", ttl };
  };
  cache(definitions.at(-1));
  cache(system.at(-1));
  const userMessages = messages.filter((message) => message.role === "user");
  const lastUser = userMessages.at(-1);
  // A pending system update can make the summary prompt share the same user turn
  // as the last real input. Keep the preceding cache boundary ahead of that suffix.
  const beforeSummary = context.compacting && messages.at(-1)?.role === "system"
    ? lastUser?.content.at(-2) : undefined;
  cache(beforeSummary ?? userMessages.at(-2)?.content.at(-1));
  cache(lastUser?.content.at(-1), context.compacting ? "5m" : "1h");

  const effort = reasoningEffort(route, request.reasoning?.effort);
  const body: Record<string, any> = {
    thinking: effort === "none" ? { type: "disabled" } : {
      type: "adaptive", display: reasoningSummaryRequested(request) ? "summarized" : "omitted",
    },
    ...(effort !== "none" ? { output_config: { effort } } : {}),
    max_tokens: request.max_output_tokens ?? route.profile.max_output_tokens,
  };
  for (const name of ["temperature", "top_p"] as const) {
    if (request[name] !== undefined) body[name] = request[name];
  }
  let choice = toolChoice(request.tool_choice, tools);
  if (tools.entries.length && typeof request.parallel_tool_calls === "boolean" && choice?.type !== "none") {
    choice = { ...(choice ?? { type: "auto" }), disable_parallel_tool_use: !request.parallel_tool_calls };
  }
  if (choice) body.tool_choice = choice;
  const format = request.text?.format;
  if (format !== undefined && format.type !== "text") {
    if (format.type !== "json_schema") throw new BridgeError(`Messages does not support text format ${String(format.type)}.`);
    body.output_config = { ...body.output_config, format: { type: "json_schema", schema: claudeStrictSchema(format.schema) } };
  }
  Object.assign(body, route.upstream.options, route.config.options, {
    model: route.config.model, messages, stream: true,
  });
  // Native options remain authoritative. Modes such as between_tools do not
  // support binding controls; do not change the caller's chosen thinking mode.
  if (["adaptive", "enabled"].includes(body.thinking?.type) &&
      settings.thinking_mismatch !== "upstream_default") {
    body.thinking = {
      ...body.thinking,
      block_binding: {
        prefix_mismatch_behavior: settings.thinking_mismatch,
        ...body.thinking.block_binding,
      },
    };
  }
  if (system.length) body.system = system;
  else delete body.system;
  if (definitions.length) body.tools = definitions;
  else delete body.tools;
  if (context.compacting) {
    if (body.output_config) {
      body.output_config = { ...body.output_config };
      delete body.output_config.format;
    }
  }
  const betas = [THINKING_BINDING_BETA];
  if (messages.some(message => message.output_config)) betas.push(PER_MESSAGE_EFFORT_BETA);
  if (updates.size) betas.push(INLINE_TOOLS_BETA);
  return { body, tools, betas, continuationBefore };
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new BridgeError("Messages stream has invalid or missing token usage.", "upstream_error", 502);
  }
  return value;
}

function validateUsage(value: any, required: string[]): void {
  for (const field of required) tokenCount(value?.[field]);
  for (const field of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
    if (value?.[field] !== undefined) tokenCount(value[field]);
  }
  if (value?.output_tokens_details?.thinking_tokens !== undefined) tokenCount(value.output_tokens_details.thinking_tokens);
}

export const runAnthropic: Backend = async (context, writer) => {
  const { body, tools, betas, continuationBefore } = buildAnthropicRequest(context);
  const response = await upstreamFetch(context.route, "/messages", body, context.signal, context.requestHeaders, { "anthropic-beta": betas }, context.fetch);
  context.onAccepted?.(response.headers);
  if (!response.body) throw new BridgeError("Messages returned an empty stream.", "upstream_error", 502);
  // Schema enforcement can invalidate the whole turn, including earlier reasoning.
  const jsonOutput = body.output_config?.format?.type === "json_schema";
  const constrained = jsonOutput || tools.entries.some(tool => tool.strict === true);
  if (constrained) writer.beginToolOutput();
  const blocks = new Map<number, { value: Block; json: string; continuationBefore?: string }>();
  const toolIds = new Set<string>();
  let pendingContinuation = continuationBefore;
  let rawUsage: Block = {};
  let started = false;
  let sawTool = false;
  let toolError: string | undefined;
  let lastText: string | undefined;
  let stopEvent: Block | undefined;
  let stopped = false;
  for await (const { json: event } of parseJsonSse(response.body)) {
    if (event.type === "error") throw upstreamError(undefined, event, response.headers);
    if (event.type === "ping") { writer.keepalive(); continue; }
    if (event.type === "message_delta" && event.delta?.stop_reason === "schema_enforcement_failed") {
      // An unknown Responses error code would replay this turn automatically.
      // Stop here so even a subsequent disconnect cannot replace the terminal failure.
      throw new BridgeError(
        "Messages reported schema_enforcement_failed. The output was discarded. Check the schema and any server-side tool effects before retrying.",
        "invalid_prompt", 400, undefined, { upstream: { body: event } },
      );
    }
    if ((stopped || stopEvent) && (event.type === "message_start" || event.type === "content_block_start" ||
        event.type === "content_block_delta" || event.type === "content_block_stop" || event.delta?.stop_reason != null)) {
      throw new BridgeError("Messages sent conflicting events after the response ended. Tool calls were discarded.");
    }
    if (event.type === "message_start") {
      validateUsage(event.message?.usage, ["input_tokens", "output_tokens"]);
      started = true;
      rawUsage = { ...rawUsage, ...event.message?.usage };
    } else if (event.type === "content_block_start") {
      const value: Block = { ...event.content_block };
      if (blocks.has(event.index)) throw new BridgeError("Messages restarted an unfinished output block.");
      if (!["text", "thinking", "redacted_thinking", "tool_use"].includes(value.type)) {
        throw new BridgeError(`Unsupported Messages output block: ${String(value.type)}.`);
      }
      // Only the first native block can anchor the response's leading boundary.
      blocks.set(event.index, { value, json: "", continuationBefore: pendingContinuation });
      pendingContinuation = undefined;
      if (value.type === "text" && value.text) writer.textDelta(value.text);
      if (value.type === "thinking") writer.reasoningDelta(value.thinking ?? "");
      if (value.type === "tool_use") {
        sawTool = true;
        writer.beginToolOutput();
        if (typeof value.id === "string") {
          if (toolIds.has(value.id)) throw new BridgeError("Messages repeated a tool call ID. Tool calls were discarded.");
          toolIds.add(value.id);
        }
      }
    } else if (event.type === "content_block_delta") {
      const block = blocks.get(event.index);
      if (!block) throw new BridgeError("Messages sent a delta before its block.", "upstream_error", 502);
      const delta = event.delta;
      if (delta.type === "text_delta") {
        block.value.text = (block.value.text ?? "") + delta.text;
        writer.textDelta(delta.text);
      } else if (delta.type === "thinking_delta") {
        block.value.thinking = (block.value.thinking ?? "") + delta.thinking;
        writer.reasoningDelta(delta.thinking);
      } else if (delta.type === "signature_delta") {
        block.value.signature = (block.value.signature ?? "") + delta.signature;
      } else if (delta.type === "input_json_delta") block.json += delta.partial_json;
      else if (delta.type !== "citations_delta") throw new BridgeError(`Unsupported Messages delta: ${String(delta.type)}.`);
    } else if (event.type === "content_block_stop") {
      const block = blocks.get(event.index);
      if (!block) throw new BridgeError("Messages stopped an unknown block.", "upstream_error", 502);
      if (block.value.type === "thinking" || block.value.type === "redacted_thinking") {
        const state = {
          source: context.route.origin,
          format: context.route.profile.reasoning_format,
          data: block.value,
          ...(block.continuationBefore !== undefined ? { continuation_before: block.continuationBefore } : {}),
        };
        writer.endReasoning(encodeReasoning(state));
      } else if (block.value.type === "tool_use") {
        // Truncated input can precede a more specific terminal error.
        const { id, name, input } = block.value;
        let call;
        try { call = prepareToolCall(tools, id, name, parseArguments(block.json || input)); }
        catch (error) {
          if (!(error instanceof BridgeError)) throw error;
          toolError ??= error.message;
        }
        if (call) writeToolCall(writer, call);
      } else if (block.value.type === "text") {
        lastText = block.value.text;
        writer.closeMessage();
      }
      blocks.delete(event.index);
    } else if (event.type === "message_delta") {
      if (event.delta?.stop_reason != null) stopEvent = event;
      else validateUsage(event.usage, ["output_tokens"]);
      rawUsage = { ...rawUsage, ...event.usage };
    } else if (event.type === "message_stop") stopped = true;
  }
  // A strict tool block may remain open on an early stop. Keep the actual
  // terminal event and its classification even when the output is incomplete.
  if ([...blocks.values()].some(block => block.value.type === "tool_use")) {
    toolError ??= "Messages left a tool_use block incomplete.";
  }
  const failure = (message: string, code = "upstream_error", status = 502) => new BridgeError(
    toolError ? `${message} ${toolError}` : message, code, status, undefined, stopEvent && { upstream: { body: stopEvent } },
  );
  const stopReason = stopEvent?.delta.stop_reason;
  if (stopReason === "model_context_window_exceeded") {
    throw failure("Messages reached the model context window before completing the response.", "context_length_exceeded", 400);
  }
  if (stopReason === "refusal") {
    const details = stopEvent?.delta?.stop_details;
    const diagnostic = [details?.category, details?.explanation]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    throw failure(`Messages refused the request.${diagnostic.length ? ` ${diagnostic.join(": ")}` : ""}`, "invalid_prompt", 400);
  }
  if (stopReason === "max_tokens") {
    const message = "Messages reached max_tokens before completing the response.";
    throw constrained || sawTool ? failure(message) : failure(message, "invalid_prompt", 400);
  }
  if (!started || !stopped || !stopEvent || !stopReason) {
    throw failure("Messages stream ended before the message was complete.");
  }
  if (sawTool !== (stopReason === "tool_use")) {
    throw failure(`Messages stop reason ${stopReason} does not match the returned tool calls.`);
  }
  if (jsonOutput && !sawTool && stopReason !== "end_turn") {
    throw failure(`Messages stopped with ${stopReason} before completing the JSON output.`);
  }
  if (blocks.size || toolError) {
    throw failure(`Messages returned incomplete output at ${stopReason}.`);
  }
  if (jsonOutput && !sawTool) {
    // Earlier text blocks can contain unfinished JSON. Only the last one is the answer.
    if (typeof lastText !== "string" || !lastText.trim()) throw failure("Messages ended without JSON output.");
    try { JSON.parse(lastText); }
    catch { throw failure("Messages returned invalid JSON in the final text block."); }
  }
  if (!["end_turn", "stop_sequence", "tool_use", "pause_turn"].includes(stopReason)) {
    throw failure(`Unsupported Messages stop reason: ${stopReason}.`);
  }
  validateUsage(stopEvent.usage, ["output_tokens"]);
  const usage = {
    input_tokens: tokenCount(rawUsage.input_tokens + (rawUsage.cache_read_input_tokens ?? 0) + (rawUsage.cache_creation_input_tokens ?? 0)),
    cached_tokens: rawUsage.cache_read_input_tokens ?? 0,
    cache_write_tokens: rawUsage.cache_creation_input_tokens ?? 0,
    output_tokens: tokenCount(rawUsage.output_tokens),
    ...(rawUsage.output_tokens_details?.thinking_tokens != null ? { reasoning_tokens: rawUsage.output_tokens_details.thinking_tokens } : {}),
  };
  return {
    usage,
    endTurn: stopReason !== "tool_use" && stopReason !== "pause_turn",
  };
};
