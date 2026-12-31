// JSON views of captured exchanges. Bodies stay complete; the UI decides how
// much to show. Annotations use the same replay rules as prepareHistory.
import type { ServerResponse } from "node:http";
import { resolveClaudeOptions } from "../adapter-options.ts";
import { decodeCompaction, decodeReasoning, type CompactionCarrier } from "../carrier.ts";
import { resolveModel, upstreamBaseUrl } from "../config.ts";
import { replaysReasoning, restoresNativeCompaction } from "../history.ts";
import { toolCallDiagnostic } from "../tool-calls.ts";
import type { ResolvedModel, StateOrigin } from "../types.ts";
import type { Exchange, Inspector, Message, Part } from "./capture.ts";

export interface SseRecord { t: number; event: string | null; data: string }

type Outcome = "active" | "completed" | "incomplete" | "failed" | "error" | "aborted";
interface Result { outcome: Outcome; error: string | null; usage: unknown }

interface Failure { kind: "http" | "protocol" | "transport"; message: string | null }
interface ObservedFailure { diagnostic: Failure; result: Result }
export interface ToolDiagnostic {
  target: "client.request" | "client.response";
  pointer: string;
  event?: number;
  call_id: string;
  name: string;
  message: string;
}

export interface Annotation {
  target: "client.request" | "client.response";
  pointer: string;
  event?: number;
  kind: "reasoning" | "compaction";
  decision: "replay" | "passthrough" | "drop" | "native" | "summary" | "handoff" | "reject" | "output";
  reason: string;
  source: { aliases: string[]; model: string; adapter: string; origin_id: string } | null;
  format: string | null;
  decoded: unknown;
}

/** Splits timed text into SSE events. An event takes the time of the part that completed it. */
export function sseEvents(parts: readonly Part[], finished = true): SseRecord[] {
  const events: SseRecord[] = [];
  let event: string | null = null;
  let data: string[] = [];
  let hasData = false;
  const line = (text: string, t: number) => {
    if (text === "") {
      if (hasData) events.push({ t, event, data: data.join("\n") });
      event = null;
      data = [];
      hasData = false;
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") { data.push(value); hasData = true; }
    else if (field === "event") event = value;
  };
  let buffer = "";
  let t = 0;
  for (const part of parts) {
    t = part.t;
    buffer += part.text;
    let start = 0;
    // A trailing CR waits for the next part, which may start with LF.
    for (const match of buffer.matchAll(/\r\n|\n|\r(?=[^\n])/g)) {
      line(buffer.slice(start, match.index), t);
      start = match.index + match[0].length;
    }
    buffer = buffer.slice(start);
  }
  if (finished) {
    if (buffer.endsWith("\r")) buffer = buffer.slice(0, -1);
    if (buffer) line(buffer, t);
    line("", t);
  }
  return events;
}

function isSse(message: Message): boolean {
  return (message.headers?.["content-type"] ?? "").toLowerCase().includes("text/event-stream");
}

function parse(text: string | undefined): any {
  if (text === undefined) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

function terminal(data: any, status?: number): Result | undefined {
  const response = data?.response;
  switch (data?.type) {
    case "response.completed": return { outcome: "completed", error: null, usage: response?.usage ?? null };
    case "response.incomplete": return { outcome: "incomplete", error: response?.incomplete_details?.reason ?? null, usage: response?.usage ?? null };
    case "response.failed": return { outcome: "failed", error: response?.error?.message ?? null, usage: response?.usage ?? null };
    case "error": return { outcome: "error", error: data.error?.message ?? data.message ?? null, usage: null };
  }
  if (status !== undefined && data?.object === "response") {
    if (data.status === "completed") return { outcome: "completed", error: null, usage: data.usage ?? null };
    if (data.status === "incomplete") return { outcome: "incomplete", error: data.incomplete_details?.reason ?? null, usage: data.usage ?? null };
    if (data.status === "failed") return { outcome: "failed", error: data.error?.message ?? null, usage: data.usage ?? null };
  }
  return undefined;
}

const results = new WeakMap<Exchange, Result>();
const failures = new WeakMap<Message, ObservedFailure | null>();

/** A connection close must not hide an error already reported on that response. */
function responseFailure(response: Message): ObservedFailure | null {
  if (failures.has(response)) return failures.get(response)!;
  let failure: ObservedFailure | null = null;
  if ((response.status ?? 0) >= 400) {
    const body = parse(response.text());
    const message = body?.error?.message ?? (typeof body?.error === "string" ? body.error : null);
    const error = message ?? response.text().slice(0, 200);
    failure = { diagnostic: { kind: "http", message: error }, result: { outcome: "error", error, usage: null } };
  } else if (response.end === "error") {
    const error = response.error ?? null;
    failure = { diagnostic: { kind: "transport", message: error }, result: { outcome: "error", error, usage: null } };
  } else {
    const data = isSse(response)
      ? sseEvents(response.parts, response.end === "complete" || response.end === "unread").map(event => parse(event.data))
      : [parse(response.text())];
    for (let i = data.length - 1; i >= 0; i--) {
      const found = terminal(data[i], response.status);
      if (found?.outcome === "failed" || found?.outcome === "error") {
        failure = { diagnostic: { kind: "protocol", message: found.error }, result: found };
        break;
      }
      if (typeof data[i]?.error === "string" || (data[i]?.error && typeof data[i].error === "object")) {
        const error = typeof data[i].error === "string" ? data[i].error : data[i].error.message ?? null;
        failure = { diagnostic: { kind: "protocol", message: error }, result: { outcome: "error", error, usage: null } };
        break;
      }
    }
  }
  if (response.end !== "active") failures.set(response, failure);
  return failure;
}

/** What the client saw, from its terminal event or JSON body. */
function result(exchange: Exchange): Result {
  if (!exchange.closed) return { outcome: "active", error: null, usage: null };
  const cached = results.get(exchange);
  if (cached) return cached;
  const response = exchange.response;
  const failure = responseFailure(response);
  let value: Result;
  if (failure) value = failure.result;
  else if (response.end === "cancelled") value = { outcome: "aborted", error: response.error ?? null, usage: null };
  else if (response.status === undefined) value = { outcome: "error", error: "No response was written", usage: null };
  else if (isSse(response)) {
    const events = sseEvents(response.parts);
    value = { outcome: "error", error: "Stream ended without a terminal event", usage: null };
    for (let i = events.length - 1; i >= 0; i--) {
      const found = terminal(parse(events[i].data));
      if (found) { value = found; break; }
    }
  } else {
    const body = parse(response.text());
    const message = body?.error?.message ?? (typeof body?.error === "string" ? body.error : null);
    value = response.status >= 400
      ? { outcome: "error", error: message ?? response.text().slice(0, 200), usage: null }
      : terminal(body, response.status) ?? { outcome: "completed", error: null, usage: body?.usage ?? null };
  }
  results.set(exchange, value);
  return value;
}

const toolNotes = new WeakMap<Exchange, ToolDiagnostic[]>();

function toolDiagnostics(exchange: Exchange): ToolDiagnostic[] {
  const cached = toolNotes.get(exchange);
  if (cached) return cached;
  const notes: ToolDiagnostic[] = [];
  const outputCalls = new Set<string>();
  const add = (item: any, target: ToolDiagnostic["target"], pointer: string, event?: number) => {
    if (!item || typeof item !== "object") return;
    const diagnostic = toolCallDiagnostic(item);
    if (!diagnostic) return;
    if (target === "client.response") {
      if (!["function_call", "custom_tool_call"].includes(item.type) || outputCalls.has(item.call_id)) return;
      outputCalls.add(item.call_id);
    }
    notes.push({ target, pointer, ...(event === undefined ? {} : { event }), call_id: item.call_id, ...diagnostic });
  };
  if (exchange.requestText?.includes("cxbt1_")) {
    const input = parse(exchange.requestText)?.input;
    if (Array.isArray(input)) input.forEach((item, index) => add(item, "client.request", `/input/${index}`));
  }
  if (exchange.response.text().includes("cxbt1_")) {
    if (isSse(exchange.response)) {
      sseEvents(exchange.response.parts, exchange.response.end === "complete").forEach((event, index) => {
        const data = parse(event.data);
        // Added/delta events are tentative; codeks persists completed items only.
        if (data?.type === "response.output_item.done") add(data.item, "client.response", "/item", index);
      });
    } else {
      const output = parse(exchange.response.text())?.output;
      if (Array.isArray(output)) output.forEach((item, index) => add(item, "client.response", `/output/${index}`));
    }
  }
  if (exchange.closed) toolNotes.set(exchange, notes);
  return notes;
}

const originNames = new WeakMap<Inspector, Map<string, string[]>>();

/** Maps source fingerprints back to the aliases that produce them. */
function aliases(inspector: Inspector): Map<string, string[]> {
  let names = originNames.get(inspector);
  if (names) return names;
  names = new Map();
  for (const alias of Object.keys(inspector.config.models)) {
    const id = resolveModel(inspector.config, alias).origin.id;
    names.set(id, [...names.get(id) ?? [], alias]);
  }
  originNames.set(inspector, names);
  return names;
}

function source(inspector: Inspector, origin: StateOrigin): Annotation["source"] {
  return { aliases: aliases(inspector).get(origin.id) ?? [], model: origin.model, adapter: origin.adapter, origin_id: origin.id };
}

function header(exchange: Exchange, name: string): string | null {
  return exchange.headers[name] ?? null;
}

function standaloneConnection(exchange: Exchange) {
  const { config } = exchange.inspector;
  if (exchange.meta.kind === "search") return config.web_search;
  if (exchange.meta.kind === "image_generation") return config.image_generation;
}

export function summary(exchange: Exchange) {
  const { outcome, error, usage } = result(exchange);
  const route = exchange.route;
  const standalone = standaloneConnection(exchange);
  return {
    id: exchange.id,
    seq: exchange.seq,
    rev: exchange.rev,
    started_at: exchange.startedAt,
    duration_ms: exchange.durationMs ?? null,
    active: !exchange.closed,
    model: exchange.meta.model,
    adapter: route?.profile.id ?? null,
    api: route?.profile.api ?? (standalone ? "responses" : null),
    upstream: route?.config.upstream ?? standalone?.upstream ?? null,
    upstream_model: route?.config.model ?? (standalone ? exchange.meta.model : null),
    kind: exchange.meta.kind,
    stream: exchange.meta.stream,
    status: exchange.response.status ?? null,
    outcome,
    error,
    usage,
    tool_error_count: toolDiagnostics(exchange).filter(note => note.target === "client.response").length,
    thread: {
      session_id: header(exchange, "session-id") ?? header(exchange, "session_id"),
      thread_id: header(exchange, "thread-id") ?? header(exchange, "thread_id"),
      parent_thread_id: header(exchange, "x-codex-parent-thread-id"),
      subagent: header(exchange, "x-openai-subagent"),
      window_id: header(exchange, "x-codex-window-id"),
    },
    input_items: exchange.meta.input_items,
    preview: exchange.meta.preview,
    upstream_calls: exchange.calls.map(call => ({
      label: call.label,
      status: call.response?.status ?? null,
      end: call.response?.end ?? (call.error !== undefined ? "error" : "active"),
      ...(call.response && responseFailure(call.response) ? { failure: responseFailure(call.response)!.diagnostic } : {}),
    })),
    bytes: {
      request: exchange.requestBytes,
      response: exchange.response.bytes,
      upstream_request: exchange.calls.reduce((sum, call) => sum + call.bytes, 0),
      upstream_response: exchange.calls.reduce((sum, call) => sum + (call.response?.bytes ?? 0), 0),
    },
  };
}

function routeView(inspector: Inspector, route: ResolvedModel, responsesLite: boolean | undefined) {
  const names = (ids: ReadonlySet<string>) => [...new Set([...ids].flatMap(id => aliases(inspector).get(id) ?? []))];
  return {
    alias: route.slug,
    catalog: route.config.catalog,
    adapter: route.profile.id,
    api: route.profile.api,
    upstream: route.config.upstream,
    base_url: upstreamBaseUrl(route.upstream),
    upstream_model: route.config.model,
    origin_id: route.origin.id,
    reasoning_format: route.profile.reasoning_format,
    native_compaction_format: route.profile.native_compaction_format ?? null,
    compaction_mode: route.compaction.mode,
    native_replay: route.compaction.native_replay,
    replay: {
      reasoning_from: names(route.replay.reasoning), native_compaction_from: names(route.replay.native_compaction),
      unrecognized: route.replay.unrecognized,
    },
    responses_lite: responsesLite ?? false,
    use_responses_lite: route.profile.model_info.use_responses_lite,
    supports_reasoning_effort_updates: route.profile.model_info.supports_reasoning_effort_updates,
    ...(route.profile.id === "claude-messages" ? { claude_settings: resolveClaudeOptions(route) } : {}),
  };
}

function messageView(message: Message | undefined) {
  if (!message) return null;
  return {
    status: message.status ?? null,
    status_text: message.statusText ?? null,
    headers: message.headers ?? {},
    headers_ms: message.headersMs ?? null,
    ended_ms: message.endedMs ?? null,
    end: message.end,
    error: message.error ?? null,
    failure: responseFailure(message)?.diagnostic ?? null,
    body: { text: message.text(), bytes: message.bytes },
    events: isSse(message) ? sseEvents(message.parts, message.end !== "active") : null,
  };
}

function reasoningInput(inspector: Inspector, route: ResolvedModel, item: any, pointer: string): Annotation {
  const base = { target: "client.request" as const, pointer, kind: "reasoning" as const };
  const carrier = decodeReasoning(item.encrypted_content);
  if (!carrier) return unrecognizedInput(base, route);
  const replay = replaysReasoning(carrier, route);
  const reason = replay
    ? carrier.source.id === route.origin.id ? "same_source" : "allowed_source"
    : route.replay.reasoning.has(carrier.source.id) ? "format_mismatch" : "source_not_allowed";
  return { ...base, decision: replay ? "replay" : "drop", reason, source: source(inspector, carrier.source), format: carrier.format, decoded: carrier };
}

function compactionInput(inspector: Inspector, route: ResolvedModel, item: any, pointer: string): Annotation {
  const base = { target: "client.request" as const, pointer, kind: "compaction" as const };
  const carrier: CompactionCarrier | undefined = decodeCompaction(item.encrypted_content);
  if (!carrier) return unrecognizedInput(base, route);
  const native = carrier.native;
  const restored = restoresNativeCompaction(carrier, route);
  const reason = restored ? "native_restored"
    : !native ? "no_native"
      : !route.compaction.native_replay ? "native_replay_disabled"
        : !route.replay.native_compaction.has(native.source.id) ? "source_not_allowed" : "format_mismatch";
  return {
    ...base, decision: restored ? "native" : carrier.summary !== undefined ? "summary" : "handoff", reason,
    source: native ? source(inspector, native.source) : null, format: native?.format ?? null, decoded: carrier,
  };
}

function unrecognizedInput(base: Pick<Annotation, "target" | "pointer" | "kind">, route: ResolvedModel): Annotation {
  return {
    ...base, decision: route.replay.unrecognized === "error" ? "reject" : route.replay.unrecognized,
    reason: "unrecognized_state", source: null, format: null, decoded: null,
  };
}

function outputNote(inspector: Inspector, item: any, target: Pick<Annotation, "target" | "pointer" | "event">): Annotation | undefined {
  if (item?.type === "reasoning") {
    const carrier = decodeReasoning(item.encrypted_content);
    if (!carrier) return undefined;
    return { ...target, kind: "reasoning", decision: "output", reason: "output", source: source(inspector, carrier.source), format: carrier.format, decoded: carrier };
  }
  if (item?.type === "compaction" || item?.type === "compaction_summary") {
    const carrier = decodeCompaction(item.encrypted_content);
    if (!carrier) return undefined;
    return {
      ...target, kind: "compaction", decision: "output", reason: "output",
      source: carrier.native ? source(inspector, carrier.native.source) : null, format: carrier.native?.format ?? null, decoded: carrier,
    };
  }
  return undefined;
}

function annotations(exchange: Exchange, client: ReturnType<typeof messageView>): Annotation[] {
  if (!exchange.route) return [];
  const notes: Annotation[] = [];
  const { inspector, route } = exchange;
  const request = route ? parse(exchange.requestText) : undefined;
  if (route && Array.isArray(request?.input)) {
    request.input.forEach((item: any, index: number) => {
      const pointer = `/input/${index}`;
      if (item?.type === "reasoning") notes.push(reasoningInput(inspector, route, item, pointer));
      else if (item?.type === "compaction" || item?.type === "compaction_summary") notes.push(compactionInput(inspector, route, item, pointer));
    });
  }
  if (client?.events) {
    client.events.forEach((event, index) => {
      if (!event.data.includes("cxbr1:") && !event.data.includes("cxbc1:")) return;
      const data = parse(event.data);
      if (data?.type !== "response.output_item.done") return;
      const note = outputNote(inspector, data.item, { target: "client.response", event: index, pointer: "/item" });
      if (note) notes.push(note);
    });
  } else if (client && (client.body.text.includes("cxbr1:") || client.body.text.includes("cxbc1:"))) {
    const output = parse(client.body.text)?.output;
    if (Array.isArray(output)) output.forEach((item: any, index: number) => {
      const note = outputNote(inspector, item, { target: "client.response", pointer: `/output/${index}` });
      if (note) notes.push(note);
    });
  }
  return notes;
}

export function detail(exchange: Exchange) {
  const client = messageView(exchange.response);
  const standalone = standaloneConnection(exchange);
  return {
    ...summary(exchange),
    route: exchange.route ? routeView(exchange.inspector, exchange.route, exchange.responsesLite) : standalone ? {
      alias: exchange.meta.model, api: "responses", upstream: standalone.upstream,
      base_url: upstreamBaseUrl(exchange.inspector.config.upstreams[standalone.upstream]), upstream_model: exchange.meta.model,
    } : null,
    client: {
      request: {
        method: exchange.method,
        path: exchange.path,
        headers: exchange.headers,
        body: { text: exchange.requestText ?? "", bytes: exchange.requestBytes },
      },
      response: client,
    },
    upstream: exchange.calls.map(call => ({
      index: call.index,
      label: call.label,
      started_ms: call.startedMs,
      method: call.method,
      url: call.url,
      headers: call.headers,
      body: { text: call.text, bytes: call.bytes },
      error: call.error ?? null,
      response: messageView(call.response),
    })),
    annotations: annotations(exchange, client),
    tool_diagnostics: toolDiagnostics(exchange),
  };
}

export function stateView(inspector: Inspector) {
  let active = 0;
  for (const exchange of inspector.exchanges.values()) if (!exchange.closed) active++;
  return {
    capturing: inspector.capturing,
    exchanges: inspector.exchanges.size,
    active,
    bytes: inspector.bytes,
    max_bytes: inspector.maxBytes,
    evicted: inspector.evicted,
    rev: inspector.rev,
    started_at: inspector.startedAt,
    models: Object.entries(inspector.config.models).map(([alias, model]) => {
      const route = resolveModel(inspector.config, alias);
      return { alias, catalog: model.catalog, adapter: route.profile.id, api: route.profile.api, upstream: model.upstream, upstream_model: model.model };
    }),
  };
}

export function listView(inspector: Inspector, since: number) {
  const exchanges = [...inspector.exchanges.values()];
  return { rev: inspector.rev, ids: exchanges.map(exchange => exchange.id), exchanges: exchanges.filter(exchange => exchange.rev > since).map(summary) };
}

function drained(res: ServerResponse): Promise<void> {
  return new Promise(resolve => {
    const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
    res.once("drain", done);
    res.once("close", done);
  });
}

/** Streams a snapshot of the requested exchanges without building one large string. */
export async function writeExport(exchanges: readonly Exchange[], res: ServerResponse): Promise<void> {
  const exportedAt = Date.now();
  const stamp = new Date(exportedAt).toISOString().replace(/[:.]/g, "-");
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="codeks-bridge-capture-${stamp}.json"`,
    "cache-control": "no-store",
  });
  res.write(`{"format":"codeks-bridge-capture","version":1,"exported_at":${exportedAt},"exchanges":[`);
  let first = true;
  for (const exchange of exchanges) {
    if (res.destroyed) return;
    // A clear while waiting for drain releases the remaining bodies. Never finish a partial file.
    if (exchange.inspector.exchanges.get(exchange.id) !== exchange) { res.destroy(); return; }
    const chunk = (first ? "" : ",") + JSON.stringify(detail(exchange));
    first = false;
    if (!res.write(chunk)) await drained(res);
  }
  res.end("]}\n");
}
