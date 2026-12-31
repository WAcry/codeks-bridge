import { needsAttention } from './status.js';

const tokenCount = n => Number.isSafeInteger(n) && n >= 0;

function sample(input, cached) {
  if (!tokenCount(input) || !input || !tokenCount(cached) || cached > input) return null;
  return { input, cached, rate: cached / input };
}

/** A missing cache read count is unknown, even when the input count is present. */
export function cacheStats(usage) {
  if (!usage) return null;
  const cached = usage.input_tokens_details?.cached_tokens;
  // Responses input already includes cache reads and writes, including converted Messages.
  if (cached !== undefined) return sample(usage.input_tokens, cached);
  if (usage.prompt_tokens !== undefined) {
    return sample(usage.prompt_tokens, usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens);
  }
  if (usage.cache_read_input_tokens !== undefined) {
    const { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write = 0 } = usage;
    if (!tokenCount(input) || !tokenCount(read) || !tokenCount(write)) return null;
    return sample(input + read + write, read);
  }
  if (usage.promptTokenCount !== undefined) {
    const { promptTokenCount: prompt, toolUsePromptTokenCount: tools = 0 } = usage;
    if (!tokenCount(prompt) || !tokenCount(tools)) return null;
    return sample(prompt + tools, usage.cachedContentTokenCount);
  }
  return null;
}

export function formatRate(rate) {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) return '—';
  const percent = Math.round(rate * 1000) / 10;
  if (percent === 0 && rate > 0) return '<0.1%';
  if (percent === 100 && rate < 1) return '>99.9%';
  return `${percent}%`;
}

/** Include each filtered exchange once, using only usage delivered to the client. */
export function summarize(rows) {
  let attention = 0, active = 0, input = 0, cached = 0, count = 0;
  const durations = [];
  for (const row of rows) {
    if (needsAttention(row)) attention++;
    if (row.active || row.outcome === 'active') active++;
    else if (Number.isFinite(row.duration_ms) && row.duration_ms >= 0) durations.push(row.duration_ms);
    const stats = cacheStats(row.usage);
    if (stats) {
      input += stats.input;
      cached += stats.cached;
      count++;
    }
  }
  durations.sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const medianMs = !durations.length ? null : durations.length % 2 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2;
  const total = sample(input, cached);
  return { attention, active, cache: total && { ...total, count }, medianMs };
}
