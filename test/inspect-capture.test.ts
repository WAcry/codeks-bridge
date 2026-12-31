import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import test from "node:test";
import { captureUpstream, Inspector, withCaptureLabel } from "../src/inspect/capture.ts";

function begin(inspector: Inspector) {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const exchange = inspector.begin(req, res);
  assert.ok(exchange);
  return { exchange, close: () => res.emit("close") };
}

test("disabled capture masks an enclosing request across async boundaries", async () => {
  const outer = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true } });
  const off = new Inspector({ upstreams: {}, models: {} });
  const call = () => captureUpstream("https://example.com/responses", new Headers(), "{}");
  await outer.scope(async () => {
    const { exchange, close } = begin(outer);
    await withCaptureLabel("summary", async () => {
      await off.scope(async () => {
        await Promise.resolve();
        assert.equal(call(), undefined);
      });
      assert.equal(call()?.label, "summary");
    });
    assert.equal(call()?.label, "main");
    assert.equal(exchange.calls.length, 2);
    close();
  });
  assert.equal(off.exchanges.size, 0);
});

test("preview keeps message selection and whitespace at multipart and length boundaries", () => {
  const inspector = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true } });
  const { exchange } = inspector.scope(() => begin(inspector));
  const preview = (content: unknown) => {
    exchange.parsed({ model: "synthetic", input: [
      { role: "user", content: "earlier" }, { type: "agent_message", content }, { role: "assistant", content: "reply" },
    ] });
    return exchange.meta.preview;
  };
  assert.equal(preview([null, { text: "\t\n " }, { type: "image" }]), "earlier");
  assert.equal(preview("   a \n \tb  \r\n "), "a b");
  assert.equal(preview([{ text: " a\n " }, {}, { text: "b\u00a0c" }, { text: "d " }]), "a b c d");
  const prefix = "a".repeat(199);
  assert.equal(preview([{ text: prefix }, { text: "   " }]), prefix);
  assert.equal(preview([{ text: prefix }, { text: "next" }]), prefix + " ");
  assert.equal(preview(" \n" + "x".repeat(10_000)), "x".repeat(200));
});

test("response capture decodes UTF-8 across chunks and flushes truncated bytes exactly once", () => {
  const inspector = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true } });
  const { exchange, close } = inspector.scope(() => begin(inspector));
  const response = exchange.response;
  response.push("first");
  const bytes = Buffer.from("\uFEFF🌱🌱");
  for (const byte of bytes.subarray(0, -1)) response.push(Uint8Array.of(byte));
  assert.deepEqual(response.parts.map(part => part.text), ["first", "🌱"]);
  close();
  response.finish("complete");
  assert.equal(response.text(), "first🌱\uFFFD");
  assert.equal(response.bytes, 5 + bytes.length - 1);
  assert.equal(inspector.bytes, response.bytes);
});

test("over-cap streams recheck eviction on close and the next threshold crossing", () => {
  const inspector = new Inspector({ upstreams: {}, models: {}, inspect: { capture: true, max_mib: 1 } });
  const open = () => inspector.scope(() => begin(inspector));
  const first = open(), second = open(), third = open();
  const half = "a".repeat(inspector.maxBytes / 2);
  for (const { exchange } of [first, second, third]) exchange.received(half);
  for (let i = 0; i < 32; i++) first.exchange.response.push("a");
  assert.equal(inspector.evicted, 0);
  second.close();
  assert.deepEqual([...inspector.exchanges.keys()], ["x1", "x3"]);
  assert.equal(inspector.bytes, inspector.maxBytes + 32);
  third.close();
  assert.equal(inspector.bytes, half.length + 32);
  first.close();
  const fourth = open();
  fourth.exchange.received(half);
  assert.deepEqual([...inspector.exchanges.keys()], ["x4"]);
  assert.equal(inspector.evicted, 3);
  assert.equal(inspector.bytes, half.length);
});
