import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { advisorMeasureSchema } from './advisor-measure-config.js';
import { getAdvisorSettings } from '../src/config/advisor-config.js';
import { advisorCostParts } from '../src/codebuddy/providers/anthropic-advisor.js';
import { AnthropicMessagesProvider } from '../src/codebuddy/providers/provider-anthropic-messages.js';
import type { CodeBuddyMessage } from '../src/codebuddy/client.js';
import { resetConfigManager } from '../src/config/toml-config.js';

const cfg = advisorMeasureSchema.parse(JSON.parse(readFileSync(process.argv[2]!, 'utf8')));
const out = resolve(process.argv[3]!);
mkdirSync(out, { recursive: true });
const ledger = resolve(out, 'ledger.json');
if (existsSync(ledger)) throw new Error('Existing measurement ledger: refusing duplicate paid run');
const keyfile = readFileSync(process.argv[4]!, 'utf8');
const match = keyfile.match(/^(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*["']?([^\s"']+)/m);
if (!match) throw new Error('API key missing');
const key = match[1]!;
const configfile = resolve(out, 'config.toml');
process.env.CODEBUDDY_CONFIG = configfile;
let spent = 0;
const rows: unknown[] = [];
const save = () => writeFileSync(ledger, JSON.stringify({ spent, budget: cfg.budget_usd, rows }, null, 2));
save();
for (const variant of cfg.configurations)
  for (let repetition = 1; repetition <= cfg.repetitions; repetition++) {
    if (!cfg.allowed_models.includes(variant.model)) throw new Error('Model not authorized');
    const settings = getAdvisorSettings(cfg.advisor_overrides);
    if (!settings.model || !cfg.allowed_models.includes(settings.model))
      throw new Error('Advisor not authorized');
    const active = variant.advisor ? cfg.advisor_overrides : { native_enabled: false };
    writeFileSync(
      configfile,
      '[advisor]\n' +
        Object.entries(active)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join('\n') +
        '\n'
    );
    resetConfigManager();
    const provider = new AnthropicMessagesProvider({
      apiKey: key,
      baseURL: cfg.endpoint,
      model: variant.model,
      defaultMaxTokens: cfg.max_tokens,
    });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: cfg.task }];
    const responses = [];
    const parts = [];
    let text = '';
    let stop = '';
    const start = Date.now();
    for (let turn = 0; turn < cfg.max_requests_per_run; turn++) {
      if (spent + cfg.reserve_usd > cfg.budget_usd) throw new Error('Budget guard stopped requests');
      // Reserve before sending; if interrupted, ledger retains the pessimistic amount.
      spent += cfg.reserve_usd;
      save();
      const response = await provider.chat(messages, [], {
        maxTokens: cfg.max_tokens,
        timeoutMs: cfg.timeout_ms,
      });
      const u = response.usage!;
      const quoted =
        u.costParts ??
        advisorCostParts(
          {
            input_tokens: u.input_tokens,
            output_tokens: u.completion_tokens,
            cache_read_input_tokens: u.cache_read_input_tokens,
            cache_creation_input_tokens: u.cache_creation_input_tokens,
            cache_creation: u.cache_creation,
          },
          variant.model,
          settings
        );
      const cost = quoted.reduce((s, p) => s + p.cost, 0);
      spent += cost - cfg.reserve_usd;
      parts.push(...quoted);
      responses.push(response);
      save();
      if (spent > cfg.budget_usd) throw new Error('Budget exceeded; stop');
      const message = response.choices[0]!.message;
      text += message.content ?? '';
      stop = response.choices[0]!.finish_reason;
      messages.push({ ...message, role: 'assistant' });
      if (stop !== 'pause_turn') break;
    }
    const code = text.replace(/^```(?:javascript|js)?\s*/, '').replace(/```\s*$/, '');
    const checked = spawnSync(
      process.execPath,
      [
        '-e',
        `require('node:vm').runInNewContext(process.argv[1], { require: (id) => { if (id !== 'node:assert/strict') throw new Error('Forbidden module'); return require(id); } }, { timeout: Number(process.argv[2]) });`,
        code + '\n' + cfg.checks,
        String(cfg.timeout_ms),
      ],
      { encoding: 'utf8', timeout: cfg.timeout_ms, env: { PATH: process.env.PATH, HOME: process.env.HOME } }
    );
    const row = {
      configuration: variant.name,
      repetition,
      success: checked.status === 0,
      stop,
      duration_ms: Date.now() - start,
      parts,
      cost: parts.reduce((s, p) => s + p.cost, 0),
      test_error: checked.stderr,
      advisor_calls: responses
        .flatMap((r) => r.choices[0]!.message.anthropic_content ?? [])
        .filter((b) => b.type === 'server_tool_use' && b.name === 'advisor').length,
    };
    rows.push(row);
    writeFileSync(
      resolve(out, `${variant.name}-${repetition}.json`),
      JSON.stringify({ row, responses }, null, 2)
    );
    save();
    console.log(JSON.stringify(row));
  }
console.log(JSON.stringify({ spent }));
