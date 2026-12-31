import assert from "node:assert/strict";
import test from "node:test";

const { compareRows, matches, threadKey } = await import(new URL("../ui/list.js", import.meta.url).href);
const { problemStage } = await import(new URL("../ui/detail.js", import.meta.url).href);

test("cache and subagent filters distinguish unknown usage and match exact sequence numbers", () => {
  const row = { seq: 12, id: "x12", thread: { thread_id: "child", parent_thread_id: "parent" },
    usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 0 } } };
  assert.equal(threadKey(row), "child");
  assert.equal(matches(row, ["#12", "child"], { noCache: true, agent: true }), true);
  assert.equal(matches(row, ["#1"], {}), false);
  assert.equal(matches({ ...row, usage: { input_tokens: 50 } }, [], { noCache: true }), false);
  assert.equal(matches({ ...row, thread: { session_id: "parent" } }, [], { agent: true }), false);
});

test("ranking keeps unknown metrics last, breaks ties by newest and excludes active durations", () => {
  const usage = (input: number, cached: number) => ({ input_tokens: input, input_tokens_details: { cached_tokens: cached } });
  const rows = [
    { seq: 1, usage: usage(200, 10), duration_ms: 50 },
    { seq: 2, usage: usage(40, 2), duration_ms: 75 },
    { seq: 3, usage: usage(10, 0), duration_ms: 100 },
    { seq: 4, active: true, duration_ms: 900 },
  ];
  const order = (mode: string) => [...rows].sort(compareRows(mode)).map(row => row.seq);
  assert.deepEqual(order("newest"), [4, 3, 2, 1]);
  assert.deepEqual(order("slowest"), [3, 2, 1, 4]);
  assert.deepEqual(order("cache"), [3, 2, 1, 4]);
  assert.deepEqual(order("input"), [1, 2, 3, 4]);
});

test("locate failures in the correct upstream attempt or client and tool stages", () => {
  const upstream = [
    { label: "handoff", response: { status: 200, failure: null } },
    { label: "handoff", response: { status: 200, failure: { message: "protocol error" } } },
  ];
  assert.equal(problemStage({ upstream, outcome: "error" }), "upres:handoff#2");
  assert.equal(problemStage({ upstream: [{ label: "main", error: "transport" }] }), "upres:main");
  assert.equal(problemStage({ tool_error_count: 1, outcome: "completed" }), "ann");
  assert.equal(problemStage({ outcome: "aborted" }), "res");
  assert.equal(problemStage({ outcome: "completed" }), null);
});
