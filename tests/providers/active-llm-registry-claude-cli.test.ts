import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

vi.mock('../../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/fleet/capability-registry.js', () => ({ getLocalCapabilities: async () => ({ models: [] }) }));
vi.mock('../../src/providers/codex-oauth.js', () => ({ hasCodexCredentials: () => false }));
vi.mock('../../src/providers/xai-oauth.js', () => ({ hasXaiCredentials: () => false, getValidXaiAccessToken: async () => null }));

import { buildActiveLlmRegistry } from '../../src/providers/active-llm-registry.js';
import { resolveDefaultFailoverProviders } from '../../src/providers/provider-failover-policy.js';
import { listActiveLlmModelPool } from '../../src/providers/active-llm-model-pool.js';
import { selectFastestModel } from '../../src/fleet/model-selector.js';
import { ModelScoreboard } from '../../src/fleet/model-scoreboard.js';

let scratch: string;
let scoreboard: ModelScoreboard;
beforeAll(() => {
  mkdirSync(path.resolve('_qa'), { recursive: true });
  scratch = mkdtempSync(path.resolve('_qa/claude-registry-'));
  vi.stubEnv('HOME', scratch);
  vi.stubEnv('USERPROFILE', scratch);
  scoreboard = new ModelScoreboard(path.join(scratch, 'scores.jsonl'), { turnMetricsJournalPath: path.join(scratch, 'absent-turns.jsonl') });
});
afterAll(() => { vi.unstubAllEnvs(); rmSync(scratch, { recursive: true, force: true }); });

const claude = (items: Array<{ provider: string }>) => items.filter((c) => c.provider === 'claude-cli');
describe('Claude CLI remains absent from every automatic registry consumer without explicit selection', () => {
  for (const env of [{}, { OPENAI_API_KEY: 'test-only' }, {
    CODEBUDDY_CLAUDE_CLI_PATH: '/installed/claude',
    CODEBUDDY_CLAUDE_CLI_MODEL: 'claude-cli/custom', CLAUDE_CODE_OAUTH_TOKEN: 'test-only',
  }]) {
    it(`excludes registry and automatic fallbacks for ${Object.keys(env).join(',') || 'empty env'}`, async () => {
      const registry = await buildActiveLlmRegistry({ env });
      expect(claude(registry.all)).toEqual([]);
      expect(claude(registry.fallbacks)).toEqual([]);
      expect(claude(await resolveDefaultFailoverProviders({ env }))).toEqual([]);
    });
  }
  it('excludes the council pool in both full and registry modes', async () => {
    for (const mode of ['full', 'registry']) {
      expect(claude(await listActiveLlmModelPool({ env: { CODEBUDDY_COUNCIL_POOL: mode } }))).toEqual([]);
    }
  });
  it('does not select Claude for tool-free speech or free-only routing', async () => {
    expect(await selectFastestModel('Bonjour', { env: {}, scoreboard })).toBeNull();
    expect(await selectFastestModel('Bonjour', { env: {}, scoreboard, freeOnly: true })).toBeNull();
  });
  for (const provider of ['claude-cli', 'claude-code']) {
    it(`allows explicit provider selection (${provider}) but still excludes local-only`, async () => {
      const env = { CODEBUDDY_PROVIDER: provider };
      expect(claude((await buildActiveLlmRegistry({ env })).all)).toHaveLength(1);
      expect(claude(await listActiveLlmModelPool({ env }))).toHaveLength(1);
      expect(await selectFastestModel('Bonjour', { env, scoreboard })).toMatchObject({ provider: 'claude-cli' });
      expect(claude((await buildActiveLlmRegistry({ env, localOnly: true })).all)).toEqual([]);
    });
  }
  for (const primary of [{ provider: 'claude-cli' }, { apiKey: 'claude-cli' }, { baseURL: 'claude-cli://local' }]) {
    it(`allows an explicitly resolved primary (${Object.keys(primary)[0]}) and removes it from fallbacks`, async () => {
      const registry = await buildActiveLlmRegistry({ env: {}, primary });
      expect(claude(registry.all)).toHaveLength(1);
      expect(claude(registry.fallbacks)).toEqual([]);
    });
  }
  it('honors an explicit declared fallback chain without opting in unrelated consumers', async () => {
    const env = { CODEBUDDY_FALLBACK_CHAIN: 'claude-cli:claude-cli/default' };
    expect(claude(await resolveDefaultFailoverProviders({ env }))).toHaveLength(1);
    expect(claude((await buildActiveLlmRegistry({ env })).all)).toEqual([]);
    expect(claude(await listActiveLlmModelPool({ env }))).toEqual([]);
  });
});
