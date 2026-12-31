import assert from "node:assert/strict";
import test from "node:test";
import { usageJson } from "../src/writer.ts";

const { cacheStats, formatRate, summarize } = await import(new URL("../ui/metrics.js", import.meta.url).href);

const responses = (input: number, cached: number) => ({
  input_tokens: input, input_tokens_details: { cached_tokens: cached },
});

test("cache reads use the full input denominator across converted and native usage", () => {
  for (const usage of [
    responses(100, 80),
    { input_tokens: 5, cache_creation_input_tokens: 15, cache_read_input_tokens: 80 },
    usageJson({ input_tokens: 100, cached_tokens: 80, cache_write_tokens: 15, output_tokens: 40 }),
    { ...responses(100, 80), cache_creation_input_tokens: 15, cache_read_input_tokens: 80 },
    { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 80 } },
    { prompt_tokens: 100, prompt_cache_hit_tokens: 80, prompt_tokens_details: { cached_tokens: 0 } },
    { promptTokenCount: 90, toolUsePromptTokenCount: 10, cachedContentTokenCount: 80 },
  ]) assert.deepEqual(cacheStats(usage), { input: 100, cached: 80, rate: 0.8 });
  assert.deepEqual(cacheStats({ input_tokens: 0, cache_read_input_tokens: 10 }), { input: 10, cached: 10, rate: 1 });
  assert.deepEqual(cacheStats(responses(100, 0)), { input: 100, cached: 0, rate: 0 });
});

test("missing, invalid or contradictory counts do not become cache samples", () => {
  for (const usage of [
    null, undefined, {}, { input_tokens: 10 }, { prompt_tokens: 10 }, { total_tokens: 10 },
    { input_tokens: 10, cache_creation_input_tokens: 4 },
    { input_tokens: 10, input_tokens_details: { cached_tokens: "3" } },
    { input_tokens: null, cache_read_input_tokens: 5 },
    { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: -1 },
    { promptTokenCount: 10, toolUsePromptTokenCount: null, cachedContentTokenCount: 4 },
    responses(0, 0), responses(10, 11), responses(10, -1), responses(10.5, 1), responses(10, NaN),
    responses(Infinity, 1), responses(Number.MAX_SAFE_INTEGER + 1, 0),
  ]) assert.equal(cacheStats(usage), null);
});

test("display preserves exact endpoints and never rounds partial hits to either endpoint", () => {
  assert.equal(formatRate(0), "0%");
  assert.equal(formatRate(0.00001), "<0.1%");
  assert.equal(formatRate(0.9559), "95.6%");
  assert.equal(formatRate(0.99999), ">99.9%");
  assert.equal(formatRate(1), "100%");
  assert.equal(formatRate(null), "—");
});

test("filtered summaries weight cache hits by input and count each exchange once", () => {
  const rows = [
    { outcome: "completed", duration_ms: 200, usage: responses(900, 900) },
    { outcome: "incomplete", duration_ms: 10, usage: responses(100, 0), tool_error_count: 2 },
    { outcome: "completed", duration_ms: 30, usage: { input_tokens: 2000 }, upstream: [
      { label: "handoff", response: { status: 200, end: "complete", body: { text: JSON.stringify({ usage: responses(1000, 0) }) } } },
      { label: "main", response: { end: "cancelled" } },
    ] },
    { active: true, duration_ms: 1000 },
  ];
  const before = structuredClone(rows);
  assert.deepEqual(summarize(rows), {
    attention: 2, active: 1, cache: { input: 1000, cached: 900, rate: 0.9, count: 2 }, medianMs: 30,
  });
  assert.deepEqual(summarize(rows.slice(0, 2)), {
    attention: 1, active: 0, cache: { input: 1000, cached: 900, rate: 0.9, count: 2 }, medianMs: 105,
  });
  assert.deepEqual(rows, before);
});

test("summary distinguishes zero elapsed time from missing or unfinished samples", () => {
  assert.deepEqual(summarize([]), { attention: 0, active: 0, cache: null, medianMs: null });
  const rows = [null, -1, "2", Infinity].map(duration_ms => ({ duration_ms }));
  assert.equal(summarize(rows).medianMs, null);
  assert.equal(summarize([...rows, { duration_ms: 0 }, { outcome: "active", duration_ms: 5 }]).medianMs, 0);
});
