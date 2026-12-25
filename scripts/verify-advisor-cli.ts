import { advisorMeasureSchema } from './advisor-measure-config.js';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getAdvisorSettings } from '../src/config/advisor-config.js';
import { advisorCostParts } from '../src/codebuddy/providers/anthropic-advisor.js';
import type { AnthropicUsage } from '../src/codebuddy/providers/anthropic-message-codec.js';
const cfg = advisorMeasureSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')));
if (!cfg.smoke) throw new Error('Smoke configuration required');
const out = resolve(process.argv[3]!);
const measure = JSON.parse(readFileSync(resolve(out, 'ledger.json'), 'utf8'));
const path = resolve(out, 'cli-ledger.json');
if (existsSync(path)) throw new Error('Refusing duplicate CLI smoke');
const settings = getAdvisorSettings(cfg.advisor_overrides);
if (!settings.model || !cfg.allowed_models.includes(cfg.smoke.model) || !cfg.allowed_models.includes(settings.model))
  throw new Error('Unauthorized model');
const key = readFileSync(process.argv[4]!, 'utf8').match(
  /^(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*["']?([^\s"']+)/m
)?.[1];
if (!key) throw new Error('Missing key');
process.env.ANTHROPIC_API_KEY = key;
process.env.CODEBUDDY_PROVIDER = 'anthropic';
process.env.CODEBUDDY_ANTHROPIC_NATIVE = 'true';
process.env.CODEBUDDY_MAX_TOKENS = String(cfg.max_tokens);
process.env.CODEBUDDY_DISABLE_MCP = 'true';
process.env.CODEBUDDY_DYNAMIC_MODELS = 'false';
process.env.CODEBUDDY_PROVIDER_FALLBACK = 'false';
process.env.CODEBUDDY_CONFIG = resolve(out, 'cli-config.toml');
writeFileSync(
  process.env.CODEBUDDY_CONFIG,
  '[advisor]\n' +
    Object.entries(cfg.advisor_overrides)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .join('\n') +
    '\n'
);
const ledger: { total: number; requests: unknown[] } = { total: measure.spent, requests: [] };
const save = () => writeFileSync(path, JSON.stringify(ledger, null, 2));
save();
const original = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const address = new URL(String(url));
  if (address.origin !== cfg.endpoint) throw new Error('Smoke network allowlist');
  if (!address.pathname.endsWith('/messages')) return original(url, init);
  const body = JSON.parse(String(init?.body));
  if (!cfg.allowed_models.includes(body.model)) throw new Error('Unauthorized model');
  for (const tool of body.tools ?? [])
    if (tool.model && !cfg.allowed_models.includes(tool.model)) throw new Error('Unauthorized advisor');
  if (ledger.total + cfg.reserve_usd > cfg.budget_usd) throw new Error('Budget guard');
  ledger.total += cfg.reserve_usd;
  save();
  const response = await original(url, init);
  if (!response.ok) throw new Error(`Anthropic HTTP ${response.status}; reserve retained`);
  if (!body.stream) throw new Error('Smoke expects streaming; reserve retained');
  let usage: AnthropicUsage = {};
  let pending = '';
  let recorded = false;
  const events: unknown[] = [];
  const decoder = new TextDecoder();
  const stream = response.body!.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          for (const line of frame.split('\n'))
            if (line.startsWith('data: ')) {
              const event = JSON.parse(line.slice(6));
              events.push(event);
              if (event.type === 'message_start') usage = { ...event.message.usage };
              if (event.type === 'message_delta') usage = { ...usage, ...event.usage };
              if (event.type === 'message_stop' && !recorded) {
                recorded = true;
                const parts = advisorCostParts(usage, body.model, settings);
                const cost = parts.reduce((s, p) => s + p.cost, 0);
                ledger.total += cost - cfg.reserve_usd;
                ledger.requests.push({
                  model: body.model,
                  tools: body.tools?.map((t: { type?: string; name: string; model?: string }) => ({
                    type: t.type,
                    name: t.name,
                    model: t.model,
                  })),
                  usage,
                  parts,
                  cost,
                });
                writeFileSync(
                  resolve(out, `cli-events-${ledger.requests.length}.json`),
                  JSON.stringify(events, null, 2)
                );
                save();
              }
            }
        }
        controller.enqueue(chunk);
      },
    })
  );
  return new Response(stream, { status: response.status, headers: response.headers });
};
process.argv = [
  process.execPath,
  resolve('src/index.ts'),
  '-m',
  cfg.smoke.model,
  '--base-url',
  cfg.endpoint,
  '-p',
  cfg.smoke.task,
  '--max-tool-rounds',
  String(cfg.smoke.max_tool_rounds),
  '--output-format',
  'json',
  '--system-prompt-override',
  cfg.smoke.system,
];
await import('../src/index.js');
