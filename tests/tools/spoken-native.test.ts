import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatQuoteSummary, formatQuoteForSpeech } from '../../src/tools/stock-quote.js';
import { WebSearchTool } from '../../src/tools/web-search.js';
import { RemindTool } from '../../src/tools/registry/remind-tools.js';
import { whenRemindersPersisted } from '../../src/companion/reminders.js';
import { renderOutput } from '../../src/conversation/output-presentation.js';
afterEach(() => vi.unstubAllEnvs());
it('provides a concise spoken quote and preserves the written quote bytes', () => {
  const quote = { type: 'stock' as const, name: 'Fictif', symbol: 'FIC', price: 12.5, currency: 'EUR', change: -0.5, changePercent: -2.5, low: 10, high: 13, time: '2026-11-08 20:00' };
  expect(formatQuoteSummary(quote)).toBe('Fictif (FIC) : 12,50 EUR, en baisse -0,50 EUR (-2,50 %), séance 10,00–13,00, 2026-11-08 20:00.');
  const spoken = formatQuoteForSpeech(quote);
  expect(spoken).toContain('douze euros et cinquante centimes');
  expect(spoken).toContain('En baisse de deux virgule cinq pour cent');
  expect(spoken).toContain('vingt heures');
  expect(spoken).not.toMatch(/\d{4}-\d{2}-\d{2}|€|%/u);
});
it('searches through an injected transport and returns separate bounded speech, including cache hits', async () => {
  vi.stubEnv('SEARXNG_URL', 'http://127.0.0.1:8888');
  vi.stubEnv('CODEBUDDY_OUTPUT_SPOKEN_MAX_ITEMS', '2');
  const httpGet = vi.fn(async () => ({ data: { results: ['Alpha', 'Beta', 'Gamma'].map((title) => ({ title, url: `https://exemple.invalid/${title}`, content: 'Rendez-vous à 20:00.' })) } }));
  const tool = new WebSearchTool({ httpGet });
  const result = await tool.search('hors réseau');
  expect(result.success).toBe(true);
  expect(result.output).toContain('https://exemple.invalid/Gamma');
  expect(result.output).toContain('20:00');
  expect(result.spokenOutput).toContain('deux premiers résultats sur trois');
  expect(result.spokenOutput).toContain('vingt heures');
  expect(result.spokenOutput).not.toMatch(/https|Gamma|\*|🔍/u);
  const cached = await tool.search('hors réseau');
  expect(cached.output).toBe(result.output);
  expect(cached.spokenOutput).toBe(result.spokenOutput);
  expect(httpGet).toHaveBeenCalledTimes(1);
});
it('provides a French reminder confirmation without changing the canonical tool output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoken-remind-'));
  vi.stubEnv('CODEBUDDY_REMINDERS_FILE', join(dir, 'reminders.json'));
  try {
    const result = await new RemindTool().execute({ label: 'médicaments', time: '20:00' });
    expect(result.success).toBe(true);
    expect(result.output).toMatch(/^Reminder set: "médicaments" at 20:00 tous les jours \(id /u);
    expect(renderOutput(result.spokenOutput!, 'spoken')).toBe('C’est noté : médicaments, tous les jours à vingt heures.');
  } finally { await whenRemindersPersisted(); await rm(dir, { recursive: true, force: true }); }
});
