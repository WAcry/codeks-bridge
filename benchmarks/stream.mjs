// Offline microbenchmarks. Run with the same Node version as the TypeScript tests.
import assert from "node:assert/strict";
import { formatSse, parseJsonSse } from "../src/sse.ts";
import { ResponseWriter } from "../src/writer.ts";

async function measure(label, run) {
  for (let i = 0; i < 3; i++) await run();
  const samples = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  console.log(`${label}: ${samples[4].toFixed(2)} ms median`);
}

async function* chunks(bytes, size) {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

const count = 10_000;
const delta = "two 字";
const event = { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta };
const frame = formatSse(event);
const bytes = Buffer.from(frame.repeat(count));
const large = Buffer.from(formatSse({ ...event, delta: "x".repeat(512 * 1024) }));
async function decode(input, size, expected) {
  let length = 0;
  for await (const { json } of parseJsonSse(chunks(input, size))) length += json.delta.length;
  assert.equal(length, expected);
}

function write(sink) {
  const writer = new ResponseWriter(sink, { model: "test" });
  writer.start();
  for (let i = 0; i < count; i++) writer.textDelta(delta);
  writer.complete({ input_tokens: 1, output_tokens: count });
  assert.equal(writer.outputItems[0].content[0].text.length, count * delta.length);
}

console.log(process.version);
await measure("Decode 10k events, one per chunk", () => decode(bytes, Buffer.byteLength(frame), count * delta.length));
await measure("Decode 10k events, 16 KiB chunks", () => decode(bytes, 16384, count * delta.length));
await measure("Decode 512 KiB delta, 4 KiB chunks", () => decode(large, 4096, 512 * 1024));
await measure("Write 10k deltas to SSE", () => {
  let size = 0;
  write({ write(chunk) { size += Buffer.byteLength(chunk); } });
  assert.ok(size > count * delta.length);
});
await measure("Collect 10k deltas for JSON", () => write(undefined));
