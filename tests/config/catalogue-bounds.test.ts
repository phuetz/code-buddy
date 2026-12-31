import { afterEach, expect, it, vi } from 'vitest';
import { cleanModelFacts } from '../../src/config/model-facts.js';
import { compactPublicCatalog, refreshPublicCatalog } from '../../src/config/public-model-catalog.js';
import { discoverProviderModelDetails, isModelIdentifier } from '../../src/providers/model-discovery.js';

const url = 'https://api.x.ai/v1';
const name = 'sun-new';
afterEach(() => vi.unstubAllGlobals());

it('bounds facts and rejects control characters', () => {
  expect.soft(cleanModelFacts({ contextWindow: Number.MAX_SAFE_INTEGER, maxOutputTokens: 1e12 })).toBeUndefined();
  expect.soft(cleanModelFacts({ contextWindow: 4096, maxOutputTokens: 8192 })?.maxOutputTokens ?? 0).toBeLessThanOrEqual(4096);
  for (const c of ['\x7f', '\u009b', '\u2028', '\u2029']) expect.soft(isModelIdentifier(name + c)).toBe(false);
  const row = { limit: { context: 8192, output: 1024 } };
  const doc = compactPublicCatalog({ openai: { models: { sun: row, 'sun\n': row } } }, '');
  expect(Object.keys(doc.providers.openai!)).toEqual(['sun']);
});

it('skips a malformed row and bounds discovery work', async () => {
  const data = [{ id: '' }, ...Array.from({ length: 5100 }, (_, i) => ({ id: 'sun' + i }))];
  vi.stubGlobal('fetch', async () => Response.json({ data }));
  const rows = await discoverProviderModelDetails({ provider: 'openai', baseURL: url });
  expect(rows[0]?.id).toBe('sun0');
  expect(rows.length).toBeLessThanOrEqual(5000);
});

it('cancels the public stream as soon as the byte budget is exhausted', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  let count = 0;
  let cancelled = false;
  vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
    pull(controller) { if (++count > 36) controller.close(); else controller.enqueue(chunk); },
    cancel() { cancelled = true; },
  })));
  expect(await refreshPublicCatalog({ force: true, env: {} })).toBe('failed');
  expect(cancelled).toBe(true);
});
