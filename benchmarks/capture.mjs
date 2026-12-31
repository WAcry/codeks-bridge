// Run with node benchmarks/capture.mjs on Node >= 22.18. All traffic is synthetic.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { captureUpstream, Inspector } from "../src/inspect/capture.ts";

const url = "https://example.com/v1/responses";
const headers = new Headers({ "content-type": "application/json" });
const request = { method: "POST", url: "/v1/responses", headers: {} };
const upstream = new Response(null, { headers: { "content-type": "text/event-stream" } });
const delta = 'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n';
const chunk = new TextEncoder().encode(delta);
const body = { model: "synthetic", stream: true, input: [{ role: "user", content: "Give me a summary." }] };
const payload = JSON.stringify(body);

async function measure(label, iterations, fn) {
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    for (let j = 0; j < iterations; j++) {
      const pending = fn();
      if (pending) await pending;
    }
    if (i >= 2) samples.push((performance.now() - start) * 1e3 / iterations);
  }
  samples.sort((a, b) => a - b);
  console.log(`${label}: ${samples[3].toFixed(3)} µs/op (median of 7)`);
}

const off = new Inspector({ upstreams: {}, models: {} });
async function disabled() {
  off.begin(request, undefined);
  await Promise.resolve();
  return captureUpstream(url, headers, payload);
}
await measure("Disabled scope + begin + async upstream", 100_000, () => off.scope(disabled));
assert.equal(off.exchanges.size, 0);

function exchange(inspector) {
  const response = new EventEmitter();
  response.writableFinished = true;
  return inspector.scope(() => {
    const record = inspector.begin(request, response);
    record.received(payload);
    record.parsed(body);
    const call = captureUpstream(url, headers, payload);
    call.received(upstream);
    return { record, call, response };
  });
}

const on = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true } });
await measure("Capture one short exchange", 5_000, () => {
  const { record, call, response } = exchange(on);
  call.chunk(chunk);
  call.done("complete");
  record.response.push(delta);
  response.emit("close");
  on.clear();
});

const { record } = exchange(on);
const prompt = { model: "synthetic", input: [{ role: "user", content: [{ text: "word ".repeat(50_000) }] }] };
await measure("Parse metadata for 250 kB multipart prompt", 20, () => record.parsed(prompt));
assert.equal(record.meta.preview, "word ".repeat(40));

const padding = "a".repeat(32 * 1024);
for (const max_mib of [256, 1]) {
  const inspector = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true, max_mib } });
  await measure(`64 active streams × 128 upstream and client chunks each, ${max_mib} MiB cap`, 5, () => {
    const streams = Array.from({ length: 64 }, () => exchange(inspector));
    for (const { record } of streams) record.response.push(padding);
    for (const { record, call } of streams) {
      for (let i = 0; i < 128; i++) {
        call.chunk(chunk);
        record.response.push(delta);
      }
    }
    assert.equal(inspector.bytes, 64 * (padding.length + 2 * payload.length + 128 * 2 * chunk.length));
    for (const { response } of streams) response.emit("close");
    assert.ok(inspector.bytes <= inspector.maxBytes);
    inspector.clear();
  });
}
