// Run with Node 24+. Measure request conversion alone, without routing, transport or model latency.
import { createHash } from 'node:crypto';
import { validateConfig, resolveModel } from '../src/config.ts';
import { buildAnthropicRequest } from '../src/backends/anthropic.ts';
import { responsesBody } from '../src/backends/responses.ts';

const tools = Array.from({ length: 100 }, (_, i) => ({
  type: 'function', name: 'lookup_' + i, description: 'Look up an example record.',
  parameters: { type: 'object', properties: { key: { type: 'string' }, limit: { type: 'integer' } } },
}));
const input = [{ type: 'additional_tools', tools }];
for (let i = 0; i < 200; i++) {
  const call_id = 'call_' + i;
  input.push(
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Find ' + i }] },
    { type: 'function_call', id: 'fc_' + i, name: 'lookup_0', call_id, arguments: '{"key":"sample"}' },
    { type: 'function_call_output', call_id, output: 'sample record '.repeat(200) },
    { type: 'message', id: 'msg_' + i, role: 'assistant', content: [{ type: 'output_text', text: 'Found ' + i }] },
  );
  if (i % 10 === 0) input.push({ type: 'additional_tools', tools: [{ ...tools[0], description: 'Revision ' + i }] });
}
input.push({ type: 'message', role: 'user', content: 'Continue' });
const serialized = JSON.stringify(input);
console.log(process.version, input.length, 'items,', Buffer.byteLength(serialized), 'bytes');
for (const catalog of ['gpt-6.3-astra', 'claude-sonnet-5-6', 'claude-opus-5-6']) {
  const inline = catalog === 'claude-opus-5-6';
  const config = validateConfig({
    upstreams: { example: { base_url: 'https://example.com/v1',
      ...(inline ? { adapters: { 'claude-messages': { tool_updates: 'inline' } } } : {}) } },
    models: { test: { catalog, upstream: 'example', model: catalog } },
  });
  const ctx = { route: resolveModel(config, 'test'), signal: new AbortController().signal,
    request: { model: 'test', input: JSON.parse(serialized) } };
  const convert = catalog.startsWith('gpt') ? () => responsesBody(ctx) : () => buildAnthropicRequest(ctx).body;
  const hash = createHash('sha256').update(JSON.stringify(convert())).digest('hex').slice(0, 16);
  for (let i = 0; i < 40; i++) convert();
  const ms = Array.from({ length: 9 }, () => {
    const start = performance.now();
    for (let i = 0; i < 40; i++) convert();
    return (performance.now() - start) / 40;
  }).sort((a, b) => a - b);
  console.log(catalog, inline ? 'inline' : 'default', ms[4].toFixed(3), 'ms/request (median batch)', hash);
}
