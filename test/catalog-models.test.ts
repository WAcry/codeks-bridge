import assert from "node:assert/strict";
import test from "node:test";
import { buildGeminiRequest } from "../src/backends/gemini.ts";
import { responsesBody } from "../src/backends/responses.ts";
import { buildCatalog } from "../src/catalog.ts";
import { resolveModel, validateConfig } from "../src/config.ts";
import { catalogKeys, getCatalogEntry } from "../src/model-catalog.ts";
import { reasoningEffort } from "../src/profiles.ts";

test("GPT catalog entries record reviewed subscription provenance", () => {
  for (const key of catalogKeys) {
    const entry = getCatalogEntry(key);
    if (entry.adapter !== "gpt-responses") continue;
    const { source } = entry;
    assert.ok("endpoint" in source, key);
    assert.deepEqual(Object.keys(source).sort(), ["client_version", "endpoint", "model", "retrieved"]);
    assert.equal(source.model, key);
    assert.equal(source.endpoint, "https://chatgpt.com/backend-api/codex/models");
    assert.match(source.client_version, /^\d+\.\d+\.\d+$/);
    assert.match(source.retrieved, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(entry.model.shell_type, "unified_exec", key);
  }
});

test("GPT-6 subscription entries keep both async compaction prompts", () => {
  for (const key of catalogKeys) {
    if (!key.startsWith("gpt-6")) continue;
    const { async_compaction } = getCatalogEntry(key).model.model_messages;
    assert.match(async_compaction.before_suffix, /\S/, key);
    assert.match(async_compaction.after_suffix, /\S/, key);
  }
});

test("GPT-6.3 Astra keeps the subscription defaults and resolves special efforts on the wire", () => {
  const key = "gpt-6.3-astra";
  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: { worker: { catalog: key, upstream: "test", model: "deployment/astra" } },
  });
  const [entry] = buildCatalog(config).models;
  assert.equal(entry.default_reasoning_level, "medium");
  assert.equal(entry.context_window, 272000);
  assert.equal(entry.max_context_window, 872000);
  assert.deepEqual(entry.input_modalities, ["text", "image", "audio"]);
  assert.deepEqual(entry.service_tiers.map((tier: { id: string }) => tier.id), ["priority"]);
  assert.deepEqual(entry.supported_reasoning_levels.map((level: { effort: string }) => level.effort),
    ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.equal(entry.model_messages.persistent_turn_budget.budget_seconds, 86400);
  const route = resolveModel(config, "worker");
  const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,QQ==" };
  const body = responsesBody({
    route, signal: new AbortController().signal,
    request: {
      model: "worker", reasoning: { effort: "persistent" },
      input: [
        { type: "message", role: "user", content: [audio] },
        { type: "configuration_update", reasoning: { effort: "ultra" } },
      ],
    },
  });
  assert.equal(body.model, "deployment/astra");
  assert.equal(body.reasoning.effort, "disabled");
  assert.deepEqual(body.input[0].content, [audio]);
  assert.equal(body.input[1].reasoning.effort, "xhigh");
});

test("Persistent uses each alias's configured effort without adding a picker entry", () => {
  const model = { catalog: "gpt-6.3-astra", upstream: "test", model: "deployment/astra" };
  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: {
      custom: { ...model, reasoning: { effort_map: { medium: "medium", persistent: "xhigh" } } },
      strongest: { ...model, reasoning: { effort_map: { medium: "medium", persistent: "max" } } },
      original: model,
    },
  });
  const [custom] = buildCatalog(config).models;
  assert.deepEqual(custom.supported_reasoning_levels.map((level: { effort: string }) => level.effort),
    ["medium", "persistent"]);
  for (const [alias, expected] of [["custom", "xhigh"], ["strongest", "max"], ["original", "disabled"]]) {
    const route = resolveModel(config, alias);
    const body = responsesBody({
      route, signal: new AbortController().signal,
      request: {
        model: alias, reasoning: { effort: "disabled" },
        input: [{ type: "configuration_update", reasoning: { effort: "disabled" } }],
      },
    });
    assert.equal(body.reasoning.effort, expected);
    assert.equal(body.input[0].reasoning.effort, expected);
    assert.equal(reasoningEffort(route, "persistent"), expected);
  }
});

for (const [key, window, tiers] of [
  ["gpt-6.2-sol", 500000, ["priority", "ultrafast"]],
  ["gpt-6.2-astra", 272000, ["priority"]],
] as const) {
  test(`${key} preserves its subscription capabilities and routes Ultra to xhigh`, () => {
    const original = getCatalogEntry(key);
    const config = validateConfig({
      upstreams: { test: { base_url: "https://example.com/v1" } },
      models: { worker: { catalog: key, upstream: "test", model: `deployment/${key}` } },
    });
    const [entry] = buildCatalog(config).models;
    assert.equal(entry.context_window, window);
    assert.equal(entry.max_context_window, 872000);
    assert.equal(entry.auto_compact_token_limit, undefined);
    assert.equal(entry.supports_reasoning_effort_updates, true);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.deepEqual(entry.service_tiers.map((tier: { id: string }) => tier.id), tiers);
    assert.deepEqual(entry.model_messages, original.model.model_messages);
    assert.equal(entry.base_instructions, original.model.base_instructions);
    assert.deepEqual(entry.supported_reasoning_levels.map((level: { effort: string }) => level.effort), ["low", "medium", "high", "xhigh", "max", "ultra"]);
    const route = resolveModel(config, "worker");
    assert.equal(route.compaction.mode, "native");
    const body = responsesBody({
      route, signal: new AbortController().signal,
      request: { model: "worker", input: "Hello", reasoning: { effort: "ultra" }, service_tier: tiers.at(-1) },
    });
    assert.equal(body.model, `deployment/${key}`);
    assert.equal(body.reasoning.effort, "xhigh");
    assert.equal(body.service_tier, tiers.at(-1));
    if (key === "gpt-6.2-sol") {
      config.models.worker!.input_modalities = ["text", "audio"];
      assert.deepEqual(buildCatalog(validateConfig(config)).models[0]!.input_modalities, ["text", "audio"]);
    }
  });
}

for (const [key, defaultEffort, ultra, levels] of [
  ["gemini-3.8-flash", "medium", "high", ["low", "medium", "high", "ultra"]],
  ["gemini-4-argon", "medium", "high", ["low", "medium", "high", "ultra"]],
  ["gemini-4-carbon", "medium", "high", ["low", "medium", "high", "ultra"]],
  ["gemini-4-hydrogen", "high", "xhigh", ["low", "medium", "high", "xhigh", "ultra"]],
  ["gemini-4-neon", "high", "xhigh", ["low", "medium", "high", "xhigh", "ultra"]],
  ["gemini-helium", "high", "xhigh", ["minimal", "low", "medium", "high", "xhigh", "ultra"]],
] as const) {
  test(`${key} keeps the reviewed working budget and exposes native thinking levels`, () => {
    const template = getCatalogEntry("gpt-6.2-sol");
    const config = validateConfig({
      upstreams: { test: { base_url: "https://generativelanguage.googleapis.com/v1beta" } },
      models: { gemini: { catalog: key, upstream: "test", model: "gemini-deployment" } },
    });
    const [entry] = buildCatalog(config).models;
    assert.equal(entry.context_window, 272000);
    assert.equal(entry.max_context_window, 1048576);
    assert.equal(entry.tool_mode, "code_mode_only");
    assert.equal(entry.multi_agent_version, "v2");
    assert.equal(entry.use_responses_lite, true);
    assert.equal(entry.shell_type, "unified_exec");
    assert.equal(entry.default_reasoning_summary, "none");
    assert.equal(entry.supports_reasoning_effort_updates, true);
    assert.equal(entry.supports_image_detail_original, false);
    assert.deepEqual(entry.input_modalities, ["text", "image"]);
    assert.deepEqual(entry.service_tiers, []);
    assert.deepEqual(entry.additional_speed_tiers, []);
    assert.equal(entry.default_service_tier ?? null, null);
    assert.equal(entry.available_access_programs, undefined);
    assert.equal(entry.auto_compact_token_limit, template.model.auto_compact_token_limit);
    assert.deepEqual(getCatalogEntry(key).source, template.source);
    assert.deepEqual(entry.supported_reasoning_levels.map((level: { effort: string }) => level.effort), levels);
    const expectedMessages = structuredClone(template.model.model_messages);
    expectedMessages.instructions_template = expectedMessages.instructions_template.replace("based on GPT-6", "based on Gemini model");
    assert.deepEqual(entry.model_messages, expectedMessages);
    assert.match(entry.model_messages.instructions_template, /^You are Codex, an agent based on Gemini model\./);
    for (const level of entry.supported_reasoning_levels) {
      if (level.effort === "minimal") {
        assert.match(level.description, /minimal/i);
      } else {
        assert.deepEqual(level, template.model.supported_reasoning_levels.find((source: { effort: string }) => source.effort === level.effort));
      }
    }
    const route = resolveModel(config, "gemini");
    assert.equal(route.profile.id, "gemini-native");
    assert.equal(route.profile.api, "gemini");
    assert.equal(route.profile.max_output_tokens, undefined);
    assert.equal(route.compaction.mode, "summary");
    assert.equal(reasoningEffort(route), defaultEffort);
    assert.equal(reasoningEffort(route, "ultra"), ultra);
    assert.equal(reasoningEffort(route, "minimal"), "minimal");
    const context = { route, request: { model: "gemini", input: "Hello" }, signal: new AbortController().signal };
    const defaults = buildGeminiRequest(context).body.generationConfig;
    assert.deepEqual(defaults.thinkingConfig, { thinkingLevel: defaultEffort.toUpperCase(), includeThoughts: false });
    assert.equal(defaults.maxOutputTokens, undefined);
    if (key === "gemini-helium") {
      const minimal = buildGeminiRequest({
        ...context, request: { ...context.request, reasoning: { effort: "minimal" } },
      });
      assert.equal(minimal.body.generationConfig.thinkingConfig.thinkingLevel, "MINIMAL");
    }
    const { generationConfig } = buildGeminiRequest({
      ...context, request: { ...context.request, reasoning: { effort: "ultra", summary: "auto" }, max_output_tokens: 4096 },
    }).body;
    assert.deepEqual(generationConfig.thinkingConfig, { thinkingLevel: ultra.toUpperCase(), includeThoughts: true });
    assert.equal(generationConfig.maxOutputTokens, 4096);
  });
}

test("GPT-6.1 Terra keeps its reviewed window and resolves Ultra through xhigh", () => {
  const original = getCatalogEntry("gpt-6.1-terra");
  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: { terra: { catalog: "gpt-6.1-terra", upstream: "test", model: "terra-deployment" } },
  });
  const [entry] = buildCatalog(config).models;
  assert.equal(entry.context_window, 500000);
  assert.equal(entry.max_context_window, 872000);
  assert.equal(entry.shell_type, "unified_exec");
  assert.equal(entry.tool_mode, "code_mode_only");
  assert.equal(entry.multi_agent_version, "v2");
  assert.equal(entry.use_responses_lite, true);
  assert.deepEqual(entry.model_messages, original.model.model_messages);
  assert.equal(entry.auto_compact_token_limit, undefined);
  assert.equal(entry.default_reasoning_summary, "none");
  assert.equal(entry.supports_image_detail_original, true);
  const route = resolveModel(config, "terra");
  assert.equal(reasoningEffort(route), "low");
  assert.equal(reasoningEffort(route, "ultra"), "xhigh");
});

test("Codex Auto Review keeps its hidden subscription profile and reasoning range", () => {
  const key = "codex-auto-review";
  const original = getCatalogEntry(key);
  assert.equal(original.model.visibility, "hide");
  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: { review: { catalog: key, upstream: "test", model: "review-deployment", visibility: "hide" } },
  });
  const [entry] = buildCatalog(config).models;
  assert.equal(entry.visibility, "hide");
  assert.deepEqual(entry.model_messages, original.model.model_messages);
  assert.equal(entry.use_responses_lite, true);
  assert.equal(entry.tool_mode, "code_mode_only");
  assert.equal(entry.multi_agent_version, "v1");
  assert.equal(entry.context_window, 272000);
  assert.equal(entry.max_context_window, 872000);
  assert.equal(entry.comp_hash, "3000");
  assert.equal(entry.default_reasoning_level, "medium");
  assert.equal(entry.supported_reasoning_levels.at(-1).effort, "max");
  const route = resolveModel(config, "review");
  assert.equal(route.profile.id, "gpt-responses");
  assert.equal(reasoningEffort(route), "medium");
  assert.equal(reasoningEffort(route, "max"), "max");
});

test("GPT-Reserve keeps the subscription entry and routes as a hidden alias", () => {
  const reserve = getCatalogEntry("gpt-reserve");
  assert.equal(reserve.adapter, "gpt-responses");
  assert.equal(reserve.model.shell_type, "unified_exec");
  assert.equal(reserve.model.visibility, "hide");
  assert.equal(reserve.model.upgrade, null);

  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: { "gpt-reserve": { catalog: "gpt-reserve", upstream: "test", model: "gpt-reserve", visibility: "hide" } },
  });
  const [entry] = buildCatalog(config).models;
  assert.equal(entry.slug, "gpt-reserve");
  assert.equal(entry.visibility, "hide");
  assert.equal(entry.description, reserve.model.description);
  assert.equal(entry.upgrade, null);
  assert.equal(entry.multi_agent_version, "v1");
  assert.equal(entry.default_reasoning_level, "medium");
  const route = resolveModel(config, "gpt-reserve");
  assert.equal(route.profile.id, "gpt-responses");
  assert.equal(reasoningEffort(route), "medium");
});

test("Responses preserves Lite declarations and forwards explicit access programs", () => {
  const config = validateConfig({
    upstreams: { test: { base_url: "https://example.com/v1" } },
    models: { worker: { catalog: "gpt-6.1-sol", upstream: "test", model: "worker-deployment" } },
  });
  const route = resolveModel(config, "worker");
  const tools = [{ type: "function", name: "read", parameters: { type: "object", properties: {} } }];
  const body = responsesBody({
    route, signal: new AbortController().signal,
    request: { model: "worker", input: [{ type: "additional_tools", tools }], parallel_tool_calls: false },
  });
  assert.equal(body.model, "worker-deployment");
  assert.deepEqual(body.input, [{ type: "additional_tools", tools }]);
  assert.equal(body.tools, undefined);
  assert.equal(body.parallel_tool_calls, false);
  assert.equal(body.reasoning.effort, "low");
  for (const cyber of ["daybreak_blue", "daybreak_red"]) {
    const body = responsesBody({
      route, signal: new AbortController().signal,
      request: { model: "worker", input: "Hello", access_programs: { cyber } },
    });
    assert.deepEqual(body.access_programs, { cyber });
    assert.equal(body.model, "worker-deployment");
  }
});
