import assert from "node:assert/strict";
import test from "node:test";
import { buildAnthropicRequest } from "../src/backends/anthropic.ts";
import { buildDeepSeekRequest } from "../src/backends/deepseek.ts";
import { buildGeminiRequest } from "../src/backends/gemini.ts";
import { responsesBody, runResponses } from "../src/backends/responses.ts";
import { decodeCompaction } from "../src/carrier.ts";
import { buildCatalog } from "../src/catalog.ts";
import { collectHandoff, compact, handoffRequest } from "../src/compaction.ts";
import { resolveCompactionModel, resolveModel, validateConfig } from "../src/config.ts";
import type { BackendContext, BridgeConfig, ResponsesRequest } from "../src/types.ts";
import { ResponseWriter } from "../src/writer.ts";

const model = { catalog: "gpt-6.2-sol", upstream: "standard", model: "deployment" };
const connection = { base_url: "https://example.test/v1" };
const liteHeader = "x-openai-internal-codex-responses-lite";
const user = { type: "message", role: "user", content: "Continue." };
const update = { type: "configuration_update", reasoning: { effort: "low" } };
const read = { type: "function", name: "read", parameters: { type: "object", properties: {} } };
const declaration = (...tools: unknown[]) => ({ type: "additional_tools", role: "developer", tools });
const config = (): BridgeConfig => ({
  upstreams: {
    standard: { ...connection, use_responses_lite: false, supports_reasoning_effort_updates: false },
    original: { ...connection },
  },
  models: {
    standard: { ...model },
    lite: { ...model, use_responses_lite: true },
    effort: { ...model, supports_reasoning_effort_updates: true },
    original: { ...model, upstream: "original" },
    legacy: { ...model, upstream: "original", catalog: "gpt-5.6-sol" },
  },
});
function context(c: BridgeConfig, alias: string, request: Partial<ResponsesRequest>): BackendContext {
  return { route: resolveModel(c, alias), request: { model: alias, ...request }, signal: new AbortController().signal };
}

test("catalog and execution resolve Lite and effort independently from alias, upstream and catalog", () => {
  const c = validateConfig(config());
  const capabilities = (entry: Record<string, any>) => [entry.use_responses_lite, entry.supports_reasoning_effort_updates];
  const advertised = buildCatalog(c).models.map(entry => {
    assert.deepEqual(capabilities(entry), capabilities(resolveModel(c, entry.slug).profile.model_info));
    return [entry.slug, ...capabilities(entry)];
  });
  assert.deepEqual(advertised, [
    ["standard", false, false], ["lite", true, false], ["effort", false, true],
    ["original", true, true], ["legacy", true, false],
  ]);
  assert.deepEqual(resolveModel(c, "standard").origin, resolveModel(c, "effort").origin);
  assert.deepEqual(resolveModel(c, "standard").origin, resolveModel(c, "lite").origin);
  c.upstreams.original.supports_reasoning_effort_updates = true;
  assert.deepEqual(capabilities(resolveModel(c, "legacy").profile.model_info), [true, true]);
  c.models.legacy.supports_reasoning_effort_updates = false;
  c.models.legacy.use_responses_lite = false;
  assert.deepEqual(capabilities(resolveModel(c, "legacy").profile.model_info), [false, false]);
});

test("client capabilities reject non-boolean values at both scopes", () => {
  for (const field of ["use_responses_lite", "supports_reasoning_effort_updates"]) {
    for (const scope of ["models", "upstreams"] as const) for (const value of [null, 0, "false", {}]) {
      const c = config();
      Object.assign(c[scope].standard, { [field]: value });
      assert.throws(() => validateConfig(c), new RegExp(`${scope.slice(0, -1)} standard: ${field} must be boolean`));
    }
  }
});

test("an upstream can disable effort updates for every adapter sharing the connection", () => {
  const c = config();
  const request = { input: [user, update], reasoning: { effort: "high" } };
  for (const catalog of ["claude-sonnet-5-5", "deepseek-flash", "gemini-3.8-flash"]) {
    c.models[catalog] = { ...model, catalog };
  }
  validateConfig(c);
  const claude = buildAnthropicRequest(context(c, "claude-sonnet-5-5", request));
  assert.equal(claude.body.output_config.effort, "high");
  assert.deepEqual(claude.body.messages.map((item: any) => item.role), ["user"]);
  assert.equal(buildDeepSeekRequest(context(c, "deepseek-flash", request)).body.reasoning_effort, "high");
  assert.equal(buildGeminiRequest(context(c, "gemini-3.8-flash", request)).body.generationConfig.thinkingConfig.thinkingLevel, "HIGH");
  assert.deepEqual(responsesBody(context(c, "standard", request)).input, [user]);
});

test("standard Responses recovers native declarations without rewriting saved Lite history", () => {
  const c = config();
  const patch = { type: "custom", name: "patch", format: { type: "grammar", syntax: "regex", definition: "[a-z]+" } };
  const revised = { ...read, strict: true, parameters: { ...read.parameters, encrypted: true }, extension: "kept" };
  const files = { type: "namespace", name: "files", description: "Files", tools: [read, patch] };
  const hosted = { type: "web_search", search_context_size: "low" };
  const notice = { type: "message", role: "developer", content: "Tool definitions changed." };
  const input = [
    declaration(files, { ...hosted, search_context_size: "high" }, read), user, notice,
    declaration(hosted),
    declaration({ ...files, tools: [revised] }, { type: "namespace", name: "functions", tools: [revised] }), update,
  ];
  const request = { input, reasoning: { effort: "high", context: "all_turns", summary: "auto" }, parallel_tool_calls: false };
  const saved = structuredClone(request);
  const body = responsesBody(context(c, "effort", request));
  assert.deepEqual(body.input, [user, notice, update]);
  assert.deepEqual(body.tools, [{ ...files, tools: [revised, patch] }, hosted, revised]);
  assert.deepEqual(body.reasoning, { effort: "high", summary: "auto" });
  assert.equal(body.parallel_tool_calls, false);
  const lite = responsesBody(context(c, "lite", request));
  assert.deepEqual(lite.input, input.slice(0, -1));
  assert.deepEqual(lite.reasoning, request.reasoning);
  assert.equal(lite.tools, undefined);
  assert.deepEqual(request, saved);
});

test("current top-level tools supersede earlier Lite history and explicit native options take precedence", () => {
  const c = config();
  const reasoning = { effort: "high", context: "all_turns" };
  c.upstreams.standard.options = { reasoning: { effort: "medium" } };
  c.models.standard.options = { reasoning };
  for (const tools of [[], [read]]) {
    const request = { input: [declaration({ ...read, name: "removed" }), user], reasoning, tools };
    const body = responsesBody(context(c, "standard", request));
    assert.deepEqual(body.input, [user]);
    assert.deepEqual(body.tools, tools);
    assert.deepEqual(body.reasoning, reasoning);
  }
  assert.throws(() => responsesBody(context(c, "standard", { input: [{ type: "additional_tools" }] })), /tools array/);
});

test("Responses rewrites only its own fields when replaying immutable history", () => {
  const c = validateConfig(config());
  const message = Object.freeze({ ...user, id: "original" });
  const changes = Object.freeze({ type: "configuration_update", id: "update", reasoning: Object.freeze({ effort: "ultra" }) });
  const body = responsesBody(context(c, "original", { input: [message, changes] }));
  assert.deepEqual(body.input[0], user);
  assert.equal(body.input[1].id, undefined);
  assert.notEqual(body.input[1].reasoning.effort, "ultra");
  assert.equal(changes.reasoning.effort, "ultra");
  assert.equal(message.id, "original");
});

test("header-only Lite requests respect the model override without changing configured or inbound headers", async () => {
  const c = config();
  c.upstreams.standard.headers = { [liteHeader.toUpperCase()]: "true", "x-other": "retained" };
  const requestHeaders = new Headers({ [liteHeader]: "true", "x-client": "retained" });
  for (const alias of ["standard", "lite"]) {
    const ctx = context(c, alias, { input: "Hello" });
    await runResponses({
      ...ctx, requestHeaders, responsesLite: true,
      async fetch(_url, init) {
        const headers = new Headers(init!.headers);
        assert.equal(headers.get(liteHeader), alias === "lite" ? "true" : null);
        assert.equal(headers.get("x-client"), "retained");
        assert.equal(headers.get("x-other"), "retained");
        assert.equal(JSON.parse(init!.body as string).tools, undefined);
        return completed([]);
      },
    }, new ResponseWriter({ write() {} }, { model: alias }));
  }
  assert.equal(requestHeaders.get(liteHeader), "true");
  assert.equal(c.upstreams.standard.headers[liteHeader.toUpperCase()], "true");
});

function completed(output: unknown[]) {
  return Response.json({ id: "resp_synthetic", status: "completed", output, usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 } });
}

test("delegated compaction and deferred handoff both apply the executor's standard Responses mode", async () => {
  const c = config();
  c.models.lite.compaction = { model: "standard" };
  const ctx = context(validateConfig(c), "lite", {
    tools: [],
    input: [declaration(read), user, { type: "compaction_trigger" }], reasoning: { context: "all_turns" },
  });
  ctx.route = resolveCompactionModel(c, ctx.route);
  ctx.request.model = ctx.route.slug;
  ctx.responsesLite = true;
  ctx.requestHeaders = new Headers({ [liteHeader]: "true" });
  const checkpoint = { type: "compaction", encrypted_content: "synthetic-checkpoint" };
  let calls = 0;
  ctx.fetch = async (_url, init) => {
    const body = JSON.parse(init!.body as string);
    assert.equal(new Headers(init!.headers).has(liteHeader), false);
    assert.equal(body.reasoning.context, undefined);
    assert.deepEqual(body.tools, [read]);
    if (++calls === 1) {
      assert.deepEqual(body.input, [user, { type: "compaction_trigger" }]);
      return completed([checkpoint]);
    }
    assert.deepEqual(body.input.slice(0, -1), [user, checkpoint]);
    return completed([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Summary" }] }]);
  };
  const { item } = await compact(ctx, runResponses);
  const recipe = decodeCompaction(item.encrypted_content)!.handoff!;
  assert.deepEqual(recipe.prefix, [declaration(read)]);
  const request = handoffRequest(recipe, [user], item);
  const result = await collectHandoff({ ...ctx, request, responsesLite: recipe.responsesLite }, runResponses);
  assert.equal(result.summary, "Summary");
  assert.equal(calls, 2);
});
