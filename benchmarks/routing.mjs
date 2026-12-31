// Node >= 22.18. Synthetic configuration only, excluding network and file I/O.
import assert from "node:assert/strict";
import { buildCatalog } from "../src/catalog.ts";
import { resolveModel, validateConfig } from "../src/config.ts";
import { getCatalogEntry } from "../src/model-catalog.ts";

const key = "gpt-6.2-sol";
const config = validateConfig({
  upstreams: { a: { base_url: "https://example.com/v1" }, b: { base_url: "https://example.org/v1" } },
  models: {
    gpt: { upstream: "a", catalog: key, model: "deployment-a" },
    claude: { upstream: "b", catalog: "claude-opus-5-6", model: "deployment-b" },
    secondary: {
      upstream: "b", catalog: "gpt-6.3-astra", model: "deployment-c",
      replay: { reasoning_from: ["gpt"], native_compaction_from: ["gpt"] },
    },
    deepseek: { upstream: "a", catalog: "deepseek-flash", model: "deployment-d" },
    gemini: { upstream: "a", catalog: "gemini-4-carbon", model: "deployment-e", compaction: { model: "gpt", mode: "native" } },
  },
});

function measure(label, iterations, run) {
  const expected = run() * iterations;
  function batch() {
    let total = 0;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) total += run();
    const elapsed = performance.now() - start;
    assert.equal(total, expected);
    return elapsed * 1000 / iterations;
  }
  batch();
  const samples = Array.from({ length: 7 }, batch).sort((a, b) => a - b);
  console.log(label, samples[3].toFixed(2), "µs/op (median of 7 batches)");
}

console.log(process.version);
for (const alias of ["gpt", "claude", "secondary"]) {
  measure(`resolveModel(${alias})`, 2000, () => {
    const route = resolveModel(config, alias);
    return route.origin.id.length + route.profile.model_info.context_window + route.replay.reasoning.size;
  });
}
measure("getCatalogEntry", 3000, () => getCatalogEntry(key).model.context_window);
measure("validateConfig", 300, () => validateConfig(config).models.gpt.model.length);
measure("buildCatalog", 600, () => buildCatalog(config).models.length);
