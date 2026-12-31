import assert from "node:assert/strict";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { createBridgeServer } from "../src/server.ts";
import { formatSse, parseJsonSse } from "../src/sse.ts";

const schema = { type: "object", properties: { q: { type: "string" } }, required: ["q"], additionalProperties: false };
const json = { text: { format: { type: "json_schema", name: "result", schema } } };
const tool = { type: "function", name: "lookup", parameters: schema };
const strict = { tools: [{ ...tool, strict: true }] };
const block = (index: number, content_block: unknown) => [
  { type: "content_block_start", index, content_block }, { type: "content_block_stop", index },
];
const thought = block(0, { type: "thinking", thinking: "Synthetic summary.", signature: "synthetic_signature" });
const text = block(1, { type: "text", text: '{"q":"example"}' });
const toolUse = { type: "tool_use", id: "call_synthetic", name: "lookup" };
const call = block(2, { ...toolUse, input: { q: "example" } });
const partial = [
  { type: "content_block_start", index: 2, content_block: { ...toolUse, input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q":' } },
];

async function fixture(t: TestContext, expectTerminal = true) {
  let upstream: unknown[] = [];
  let calls = 0;
  const bridge = createBridgeServer({
    upstreams: { test: { base_url: "https://upstream.example/v1", adapters: { "claude-messages": { tool_updates: "inline" } } } },
    models: { test: { catalog: "claude-sonnet-5-6", upstream: "test", model: "synthetic" } },
  }, {
    async fetch() {
      calls++;
      return new Response(upstream.map(event => formatSse(event)).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  t.after(async () => {
    bridge.closeAllConnections();
    await new Promise<void>(resolve => bridge.close(() => resolve()));
  });
  const address = bridge.address();
  assert(address && typeof address === "object");
  return async (request: object, output: readonly unknown[], stop_reason: string, stream = true, tail: unknown[] = [{ type: "message_stop" }]) => {
    const terminal = { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 7 }, extra: "preserved" };
    upstream = [
      { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 0 } } },
      ...thought, ...output, { type: "ping" }, terminal, ...tail,
    ];
    const before = calls;
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test", input: "Test.", reasoning: { summary: "auto" }, stream, ...request }),
    });
    const events = [];
    if (stream) for await (const { json } of parseJsonSse(response.body!)) events.push(json);
    const body = stream ? events.at(-1).response : await response.json();
    assert.equal(calls, before + 1);
    if (body.error && expectTerminal) assert.deepEqual(body.error.upstream, { body: terminal });
    return { body, events, status: response.status };
  };
}

test("Claude discards the entire constrained response on schema failure or early stop", async t => {
  const send = await fixture(t);
  for (const [request, output, reason] of [
    [json, text, "schema_enforcement_failed"], [json, block(1, { type: "text", text: '{"q":' }), "stop_sequence"],
    [json, text, "stop_sequence"], [json, text, "pause_turn"],
    [strict, [...text, ...call], "schema_enforcement_failed"], [strict, call, "stop_sequence"],
    [strict, partial, "max_tokens"], [strict, [...partial, call[1]], "schema_enforcement_failed"],
  ] as const) {
    const { body, events } = await send(request, output, reason);
    assert.deepEqual(events.map(event => event.type), ["response.created", "keepalive", "response.failed"]);
    assert.deepEqual(body.output, []);
    assert.equal(body.usage, undefined);
    assert.equal(body.error.code, reason === "schema_enforcement_failed" ? "invalid_prompt" : "upstream_error");
    assert.equal(body.error.upstream.body.delta.stop_reason, reason);
    assert.match(body.error.message, new RegExp(reason));
  }
  const { status, body } = await send(json, text, "schema_enforcement_failed", false);
  assert.equal(status, 400);
  assert.equal(body.error.code, "invalid_prompt");
  assert.equal(body.error.upstream.body.delta.stop_reason, "schema_enforcement_failed");
  assert.equal(body.output, undefined);
});

test("Claude schema failure remains terminal across EOF and a conflicting success suffix", async t => {
  const send = await fixture(t);
  const laterSuccess = { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } };
  for (const tail of [[], [laterSuccess, { type: "message_stop" }]]) {
    const { events, body } = await send(strict, call, "schema_enforcement_failed", true, tail);
    assert.equal(body.error.code, "invalid_prompt");
    assert.equal(body.error.upstream.body.delta.stop_reason, "schema_enforcement_failed");
    assert.deepEqual(body.output, []);
    assert.deepEqual(events.map(event => event.type), ["response.created", "keepalive", "response.failed"]);
  }
});

test("Claude rejects repeated calls, overwritten partial blocks and calls after a stop", async t => {
  const send = await fixture(t, false);
  const repeated = block(3, { ...toolUse, input: { q: "second" } });
  for (const output of [[...call, ...repeated], [...partial, ...call], [...call, { type: "message_stop" }, ...repeated]]) {
    const { events, body } = await send(strict, output, "tool_use");
    assert.equal(body.error.code, "invalid_prompt");
    assert.deepEqual(body.output, []);
    assert(!events.some(event => event.item));
  }
});

test("Claude requires a complete JSON value in the last text block at end_turn", async t => {
  const send = await fixture(t);
  const unfinished = block(1, { type: "text", text: '{"q":' });
  for (const output of [[], unfinished, ...["", "  ", '{"q":', "true false"].map(value =>
    [...text, ...block(2, { type: "text", text: value })])]) {
    const { body, events } = await send(json, output, "end_turn");
    assert.deepEqual(events.map(event => event.type), ["response.created", "keepalive", "response.failed"]);
    assert.deepEqual(body.output, []);
    assert.equal(body.error.code, "upstream_error");
    assert.match(body.error.message, /JSON/);
  }
  assert.equal((await send(json, unfinished, "end_turn", false)).status, 502);

  const final = [
    { type: "content_block_start", index: 2, content_block: { type: "text", text: '{"q":' } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: '"done"}' } },
    { type: "content_block_stop", index: 2 },
  ];
  const answer = await send(json, [...unfinished, ...final], "end_turn");
  assert.equal(answer.body.status, "completed");
  assert.equal(answer.body.output.at(-1).phase, "final_answer");
  assert.equal(answer.body.output.at(-1).content[0].text, '{"q":"done"}');
  // The bridge checks syntax only. The provider owns schema enforcement.
  assert.equal((await send(json, block(1, { type: "text", text: "{}" }), "end_turn")).body.status, "completed");
  assert.equal((await send({ ...json, ...strict }, [...unfinished, ...call], "tool_use")).body.end_turn, false);
  assert.equal((await send(strict, unfinished, "end_turn")).body.status, "completed");
});

test("Claude requires a complete tool call and a matching tool_use stop", async t => {
  const send = await fixture(t);
  for (const reason of ["stop_sequence", "end_turn", "pause_turn"]) {
    const { events, body } = await send({ tools: [tool] }, call, reason);
    assert.equal(body.error.code, "upstream_error");
    assert(!events.some(event => event.item?.type === "function_call"));
    assert(!body.output.some((item: any) => item.type === "function_call"));
  }
  for (const output of [[], partial, [...partial, call[1]], block(2, toolUse)]) {
    const { body } = await send(strict, output, "tool_use");
    assert.equal(body.error.code, "upstream_error");
    assert.match(body.error.message, /tool/i);
    assert.deepEqual(body.output, []);
  }
  for (const [reason, code] of [["refusal", "invalid_prompt"], ["model_context_window_exceeded", "context_length_exceeded"]]) {
    const { body } = await send(strict, partial, reason);
    assert.equal(body.error.code, code);
    assert.deepEqual(body.output, []);
  }
});

test("Claude uses the effective strict flag after inline tool updates", async t => {
  const send = await fixture(t);
  const update = (enabled: boolean) => ({
    tools: [{ ...tool, strict: !enabled }],
    input: [
      { role: "user", content: "Start." }, { role: "assistant", content: "Ready." }, { role: "user", content: "Continue." },
      { type: "additional_tools", role: "developer", tools: [{ ...tool, strict: enabled }] },
    ],
  });
  const failed = await send(update(true), call, "schema_enforcement_failed");
  assert.deepEqual(failed.events.map(event => event.type), ["response.created", "keepalive", "response.failed"]);
  const plain = await send(update(false), text, "stop_sequence");
  assert.equal(plain.events[1].type, "response.output_item.added");
  assert.equal(plain.body.status, "completed");
});

test("Claude releases constrained output in order and keeps ordinary stop_sequence text streaming", async t => {
  const send = await fixture(t);
  const step = await send({ ...json, ...strict }, [...text, ...call], "tool_use");
  assert.equal(step.events[1].type, "keepalive");
  assert.equal(step.body.end_turn, false);
  assert.deepEqual(step.body.output.map((item: any) => item.type), ["reasoning", "message", "function_call"]);
  assert.equal(step.body.output[1].phase, "commentary");
  assert.equal(step.body.output[2].arguments, '{"q":"example"}');
  const answer = await send(json, text, "end_turn");
  assert.equal(answer.events[1].type, "keepalive");
  assert.equal(answer.body.output[1].phase, "final_answer");
  const plain = await send({}, text, "stop_sequence");
  const delta = plain.events.findIndex(event => event.type === "response.output_text.delta");
  assert(delta >= 0 && delta < plain.events.findIndex(event => event.type === "keepalive"));
  assert.equal(plain.body.end_turn, true);
  assert.equal(plain.body.output[1].phase, "final_answer");
});
