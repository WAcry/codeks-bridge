import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveModel, validateConfig } from "../src/config.ts";
import { catalogKeys, getCatalogEntry } from "../src/model-catalog.ts";

test("catalog copies preserve every reviewed field and share no mutable containers", () => {
  function checkContainers(a: any, b: any) {
    if (a === null || typeof a !== "object") return;
    assert.notEqual(a, b);
    for (const key of Object.keys(a)) checkContainers(a[key], b[key]);
  }
  for (const key of catalogKeys) {
    const entry = getCatalogEntry(key);
    const file = readFileSync(new URL(`../catalog/${key}.json`, import.meta.url), "utf8");
    assert.deepEqual(entry, JSON.parse(file), key);
    checkContainers(entry, getCatalogEntry(key));
  }
});

test("replay shares source IDs within a request and picks up configuration edits on the next", () => {
  const model = { catalog: "gpt-6.2-sol", upstream: "a", model: "deployment-a" };
  const config = validateConfig({
    upstreams: { a: { base_url: "https://example.com/v1" } },
    models: {
      caller: { ...model, replay: { reasoning_from: ["other", "caller"], native_compaction_from: ["other"] } },
      other: { ...model, model: "deployment-b" },
    },
  });
  const first = resolveModel(config, "caller");
  const other = resolveModel(config, "other");
  const expected = new Set([first.origin.id, other.origin.id]);
  assert.deepEqual(first.replay.reasoning, expected);
  assert.deepEqual(first.replay.native_compaction, expected);
  assert.notEqual(first.replay.reasoning, first.replay.native_compaction);

  first.profile.model_info.model_messages.instructions_template = "Modified";
  first.profile.effort_map.high = "modified";
  config.upstreams.a.use_responses_lite = false;
  config.models.other.model = "deployment-c";
  config.models.caller.replay!.native_compaction_from = [];
  const second = resolveModel(config, "caller");
  const nextOther = resolveModel(config, "other");
  assert.notEqual(nextOther.origin.id, other.origin.id);
  assert.deepEqual(second.replay.reasoning, new Set([first.origin.id, nextOther.origin.id]));
  assert.deepEqual(second.replay.native_compaction, new Set([first.origin.id]));
  assert.equal(second.profile.model_info.use_responses_lite, false);
  assert.notEqual(second.profile.model_info.model_messages.instructions_template, "Modified");
  assert.notEqual(second.profile.effort_map.high, "modified");
  config.models.other.catalog = "unknown";
  assert.throws(() => resolveModel(config, "caller"), /Unknown catalog model/);
});
