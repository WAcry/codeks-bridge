import assert from "node:assert/strict";
import test from "node:test";
import { buildAnthropicRequest } from "../src/backends/anthropic.ts";
import { summaryRequest } from "../src/compaction.ts";
import { resolveModel, validateConfig } from "../src/config.ts";
import type { ClaudeMessagesOptions, ResponsesRequest } from "../src/types.ts";

type Options = Partial<ClaudeMessagesOptions>;
const fixture = (upstream: Options, model: Options = {}, catalog = "claude-sonnet-5-6") => {
  const config = validateConfig({
    upstreams: { api: { base_url: "https://example.com/v1", adapters: { "claude-messages": upstream } } },
    models: { test: { catalog, model: "deployment", upstream: "api", adapters: { "claude-messages": model } } },
  });
  return resolveModel(config, "test");
};
const inline = { tool_updates: "inline", system_updates: "native", effort_updates: "per_message" } as const;
const f = (name: string, description: string) => ({
  type: "function", name, description, parameters: { type: "object", properties: {} },
});
const declare = (...tools: object[]) => ({ type: "additional_tools", role: "developer", tools });
const message = (role: string, content: string) => ({ type: "message", role, content });
const ns = (...tools: object[]) => ({ type: "namespace", name: "files", tools });
const user = message("user", "Start");
const assistant = message("assistant", "Done");
const more = message("user", "Continue");
const notice = message("developer", "New rule");
const update = { type: "configuration_update", reasoning: { effort: "low" } };
const first = [declare(ns(f("read", "original"), f("list", "stable"))), user];
const revision = declare(ns(f("read", "revised")));
const second = [...first, assistant, revision, notice, more, update];
const run = (route: ReturnType<typeof fixture>, input: object[], extra: Partial<ResponsesRequest> = {}) =>
  buildAnthropicRequest({ route, request: { model: "test", reasoning: { effort: "high" }, input, ...extra },
    signal: new AbortController().signal });

test("Claude connection defaults and per-alias overrides independently control three changes", () => {
  for (const tool_updates of ["inline", "top_level"] as const) {
    for (const effort_updates of ["per_message", "top_level"] as const) {
      for (const system_updates of ["native", "reminder"] as const) {
        const route = fixture({ tool_updates, effort_updates: "top_level", system_updates }, { effort_updates });
        const { body, betas, tools } = run(route, second);
        const blocks = body.messages.filter((m: any) => m.role === "system").flatMap((m: any) => m.content);
        assert.equal(body.tools[0].description, tool_updates === "inline" ? "original" : "revised");
        assert.equal(tools.get("files", "read")?.description, "revised");
        assert.equal(body.tools[1].description, "stable");
        assert.equal(betas.includes("inline-tools-2026-09-15"), tool_updates === "inline");
        assert.equal(betas.includes("mid-conversation-output-config-2026-07-01"), effort_updates === "per_message");
        assert.equal(body.output_config.effort, effort_updates === "per_message" ? "high" : "low");
        assert.equal(blocks.some((b: any) => b.text === "New rule"), system_updates === "native");
        assert.equal(JSON.stringify(body.messages).includes("<system-reminder>"), system_updates === "reminder");
      }
    }
  }
  for (const key of Object.keys(inline)) {
    for (const value of [null, true, "invalid"]) {
      assert.throws(() => fixture({ [key]: value }), new RegExp(key));
      assert.throws(() => fixture({}, { [key]: value }), new RegExp(key));
    }
  }
});

test("Claude keeps the original prefix, replaces only changed definitions and replays the same additions", () => {
  for (const catalog of ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5-5", "claude-opus-5-5"]) {
    const route = fixture(inline, {}, catalog);
    const saved = structuredClone(second);
    const start = run(route, first);
    const next = run(route, second);
    assert.deepEqual(next.body.tools, start.body.tools);
    assert.deepEqual(next.body.messages[0], start.body.messages[0]);
    assert.equal(start.betas.includes("inline-tools-2026-09-15"), false);
    const changes = next.body.messages.at(-1);
    assert.equal(changes.role, "system");
    assert.deepEqual(changes.content.map((b: any) => b.type), ["tool_addition", "text"]);
    assert.equal(changes.content[0].tool.type, "tool_definition");
    assert.equal(changes.content[0].tool.definition.name, "files__read");
    assert.equal(changes.content[0].tool.definition.description, "revised");
    const later = run(route, [...second, assistant, revision, more]);
    assert.deepEqual(later.body.messages.at(-3), changes);
    assert.equal(later.body.messages.at(-1).role, "user");
    assert.equal(later.betas.includes("inline-tools-2026-09-15"), true);
    assert.deepEqual(second, saved);
    const compact = summaryRequest({ model: "test", input: [...second, assistant, { type: "compaction_trigger" }] });
    const summary = buildAnthropicRequest({ route, request: compact, compacting: true, signal: new AbortController().signal });
    assert.deepEqual(summary.body.tools, start.body.tools);
    assert.deepEqual(summary.body.messages.at(-3), changes);
    assert.equal(summary.body.messages.at(-1).content.at(-1).cache_control.ttl, "5m");
  }
});

test("inline names stay distinct after flattening and additions follow a complete tool exchange", () => {
  const route = fixture(inline);
  const input = [
    declare(f("x-a", "first"), f("x.a", "second")), user,
    { type: "function_call", name: "x.a", call_id: "a", arguments: "{}" },
    declare(f("x a", "third")), notice,
    { type: "function_call_output", call_id: "a", output: "ok" },
  ];
  const { body, tools } = run(route, input);
  assert.deepEqual(body.messages.map((m: any) => m.role), ["user", "assistant", "user", "system"]);
  assert.equal(body.messages[2].content[0].type, "tool_result");
  assert.equal(body.messages[3].content[0].tool.definition.name, "x_a_2");
  assert.equal(tools.byFlat.get("x_a_2")?.name, "x a");
  assert.throws(() => run(route, input.slice(0, -1)), /preceding user/);
});

test("Claude tool updates respect full standard inventory and genuinely new definitions only", () => {
  const route = fixture(inline);
  const original = f("target", "v1");
  const history = [declare(original), user, assistant, declare(original), more];
  const repeated = run(route, history);
  assert.equal(repeated.betas.includes("inline-tools-2026-09-15"), false);
  assert.equal(repeated.body.messages.at(-1).role, "user");
  const empty = run(route, [user, assistant, declare(original), more]);
  assert.equal(empty.body.tools, undefined);
  assert.equal(empty.body.messages.at(-1).content[0].tool.definition.name, "target");
  route.profile.model_info.use_responses_lite = false;
  const result = run(route, history, { tools: [] });
  assert.equal(result.body.tools, undefined);
  assert.equal(result.tools.entries.length, 0);
  assert.equal(result.betas.includes("inline-tools-2026-09-15"), false);
});

test("replay reconstructs the same continuation before an inline update without a reasoning carrier", () => {
  const route = fixture(inline);
  for (const change of [notice, revision]) {
    const failed = [...first, assistant, change];
    const retry = run(route, failed);
    assert.equal(retry.continuationBefore, "Continue.");
    for (const answer of [[assistant, more], [
      { type: "function_call", namespace: "files", name: "read", call_id: "a", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: "ok" },
    ]]) {
      const next = run(route, [...failed, ...answer]);
      assert.equal(next.body.messages[2].content[0].text, "Continue.");
      assert.deepEqual(next.body.messages[3], retry.body.messages[3]);
      assert.equal(next.body.messages[4].role, "assistant");
    }
  }
});

test("an update pending at compaction keeps a breakpoint before the summary instruction", () => {
  const route = fixture(inline);
  const input = [...first, assistant, more, revision, { type: "compaction_trigger" }];
  const { body } = buildAnthropicRequest({
    route, request: summaryRequest({ model: "test", input }), compacting: true, signal: new AbortController().signal,
  });
  assert.equal(body.messages.at(-1).role, "system");
  assert.deepEqual(body.messages.at(-2).content.map((b: any) => b.cache_control.ttl), ["1h", "5m"]);
});

test("only constrained schema nodes translate nullable, including inline tools", () => {
  const route = fixture(inline);
  const literal = { nullable: true };
  const schema = {
    type: "object", additionalProperties: false,
    properties: {
      ["__proto__"]: { type: "number", nullable: true },
      nullable: { type: "string", nullable: true },
      label: { type: "string", nullable: true, enum: ["ok"] },
      items: { type: "array", items: { type: "integer", nullable: false } },
      data: { const: literal, examples: [literal] },
    },
  };
  const original = structuredClone(schema);
  const base = { ...f("lookup", "Lookup"), parameters: schema };
  const { body } = run(route, [declare(base), user, assistant, declare({ ...base, strict: true }), more],
    { text: { format: { type: "json_schema", schema } } });
  const mapped = body.output_config.format.schema;
  assert.equal(Object.hasOwn(mapped.properties, "__proto__"), true);
  assert.deepEqual(mapped.properties["__proto__"], { type: ["number", "null"] });
  assert.deepEqual(mapped.properties.nullable, { type: ["string", "null"] });
  assert.deepEqual(mapped.properties.label, { anyOf: [{ type: "string", enum: ["ok"] }, { type: "null" }] });
  assert.deepEqual(mapped.properties.items.items, { type: "integer" });
  assert.deepEqual(mapped.properties.data, original.properties.data);
  assert.deepEqual(body.messages.at(-1).content[0].tool.definition.input_schema, mapped);
  assert.deepEqual(body.tools[0].input_schema, original);
  assert.deepEqual(schema, original);
});
