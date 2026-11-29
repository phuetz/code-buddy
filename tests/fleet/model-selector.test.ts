import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { selectFastestModel, type LlmCandidate } from '../../src/fleet/model-selector.js';
import { getModelPricing, installCataloguePriceOverlays } from '../../src/config/model-pricing.js';
import { ModelScoreboard } from '../../src/fleet/model-scoreboard.js';
import type { TurnMetricsRecord } from '../../src/observability/turn-metrics.js';

/**
 * Scoreboards live in a private temp directory. Their turn-metrics journal is
 * always explicit: the default one is the ~/.codebuddy/turn-metrics.jsonl of the
 * user running the tests, whose real latencies would replace the heuristic.
 */
let scratchDir = '';
let sbCounter = 0;

beforeAll(() => {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-model-selector-'));
});

afterAll(() => {
  fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

beforeEach(() => {
  const home = path.join(scratchDir, `home-${sbCounter}`);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, '.config'));
  vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'));
  vi.stubEnv('XDG_STATE_HOME', path.join(home, '.local', 'state'));
  vi.stubEnv('XDG_CACHE_HOME', path.join(home, '.cache'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A fresh, file-backed scoreboard with no outcomes and no turn journal (each test gets its own). */
function emptyScoreboard(): ModelScoreboard {
  const id = sbCounter++;
  const file = path.join(scratchDir, `cb-sb-test-${id}.json`);
  const turns = path.join(scratchDir, `cb-turns-test-${id}-absent.jsonl`);
  return new ModelScoreboard(file, { turnMetricsJournalPath: turns });
}

function scoreboardWithTurnMetrics(records: TurnMetricsRecord[]): ModelScoreboard {
  const id = sbCounter++;
  const outcomes = path.join(scratchDir, `cb-sb-test-${id}.jsonl`);
  const turns = path.join(scratchDir, `cb-turns-test-${id}.jsonl`);
  fs.writeFileSync(turns, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  return new ModelScoreboard(outcomes, { turnMetricsJournalPath: turns });
}

function turnRecord(
  provider: string,
  model: string,
  ttfmMs: number,
): TurnMetricsRecord {
  return {
    version: 1,
    at: '2026-09-03T12:00:00.000Z',
    provider,
    model,
    ttftMs: Math.floor(ttfmMs / 2),
    ttfmMs,
    totalMs: ttfmMs + 10,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
  };
}

const QWEN_7B: LlmCandidate = {
  provider: 'ollama',
  model: 'qwen2.5:7b-instruct',
  apiKey: 'ollama',
  baseURL: 'http://127.0.0.1:11434/v1',
  isLocal: true,
  costInputUsdPerMtok: 0,
  strengths: ['tool-calling', 'fast', 'cheap', 'french'],
};
const GEMMA_31B: LlmCandidate = {
  provider: 'ollama',
  model: 'gemma4:31b',
  apiKey: 'ollama',
  baseURL: 'http://127.0.0.1:11434/v1',
  isLocal: true,
  costInputUsdPerMtok: 0,
  strengths: ['tool-calling', 'french'],
};
const GROK_FAST: LlmCandidate = {
  provider: 'grok',
  model: 'grok-3-fast',
  apiKey: 'xai-token',
  baseURL: 'https://api.x.ai/v1',
  isLocal: false,
  costInputUsdPerMtok: 0.5,
  strengths: ['tool-calling', 'fast', 'reasoning'],
};
const MOONDREAM: LlmCandidate = {
  provider: 'ollama',
  model: 'moondream:latest',
  apiKey: 'ollama',
  baseURL: 'http://127.0.0.1:11434/v1',
  isLocal: true,
  costInputUsdPerMtok: 0,
  strengths: ['vision'],
};
const EMBED: LlmCandidate = {
  provider: 'ollama',
  model: 'nomic-embed-text:latest',
  apiKey: 'ollama',
  baseURL: 'http://127.0.0.1:11434/v1',
  isLocal: true,
  costInputUsdPerMtok: 0,
  strengths: [],
};

describe('model-selector — latency-aware selection', () => {
  it('cold-start: picks the cloud "fast" model over big local ones (heuristic)', async () => {
    const sel = await selectFastestModel('Bonjour, qui es-tu ?', {
      taskType: 'french',
      candidates: [GEMMA_31B, QWEN_7B, GROK_FAST],
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('grok-3-fast');
    expect(sel?.measured).toBe(false); // no scoreboard data → heuristic
  });

  it('localOnly keeps it on-box: smallest fast local wins', async () => {
    const sel = await selectFastestModel('Bonjour, qui es-tu ?', {
      taskType: 'french',
      localOnly: true,
      candidates: [GEMMA_31B, QWEN_7B, GROK_FAST],
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('qwen2.5:7b-instruct'); // 7B heuristic < 31B
    expect(sel?.isLocal).toBe(true);
  });

  it('measured latency supersedes the size heuristic (a big model proven fast wins)', async () => {
    const sb = emptyScoreboard();
    // gemma:31b would lose on size, but it has REAL data showing it's fast here.
    sb.recordOutcome({
      at: '2026-06-26T00:00:00.000Z',
      taskType: 'french',
      model: 'gemma4:31b',
      provider: 'ollama',
      won: true,
      quality: 0.9,
      latencyMs: 900,
      costUsd: 0,
    });
    const sel = await selectFastestModel('Bonjour, qui es-tu ?', {
      taskType: 'french',
      localOnly: true,
      candidates: [GEMMA_31B, QWEN_7B],
      scoreboard: sb,
    });
    expect(sel?.model).toBe('gemma4:31b');
    expect(sel?.measured).toBe(true);
    expect(sel?.estLatencyMs).toBe(900);
  });

  it('prefers measured TTFM p50 after three real streamed turns', async () => {
    const sb = scoreboardWithTurnMetrics([
      turnRecord('ollama', 'gemma4:31b', 700),
      turnRecord('ollama', 'gemma4:31b', 800),
      turnRecord('ollama', 'gemma4:31b', 900),
    ]);

    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      localOnly: true,
      candidates: [GEMMA_31B, QWEN_7B],
      scoreboard: sb,
    });

    expect(sel?.model).toBe('gemma4:31b');
    expect(sel?.measured).toBe(true);
    expect(sel?.estLatencyMs).toBe(800);
    expect(sel?.reason).toContain('TTFM p50');
  });

  it('requires three real turns before replacing the heuristic', async () => {
    const sb = scoreboardWithTurnMetrics([
      turnRecord('ollama', 'gemma4:31b', 100),
      turnRecord('ollama', 'gemma4:31b', 110),
    ]);

    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      localOnly: true,
      candidates: [GEMMA_31B, QWEN_7B],
      scoreboard: sb,
    });

    expect(sel?.model).toBe('qwen2.5:7b-instruct');
    expect(sel?.measured).toBe(false);
  });

  it('keeps empty-journal routing byte-identical to the heuristic result', async () => {
    const sb = scoreboardWithTurnMetrics([]);
    const sel = await selectFastestModel('Bonjour, qui es-tu ?', {
      taskType: 'french',
      candidates: [GEMMA_31B, QWEN_7B, GROK_FAST],
      scoreboard: sb,
    });

    expect(JSON.stringify(sel)).toBe(JSON.stringify({
      provider: 'grok',
      model: 'grok-3-fast',
      apiKey: 'xai-token',
      baseURL: 'https://api.x.ai/v1',
      isLocal: false,
      estLatencyMs: 3000,
      measured: false,
      reason: 'french → grok-3-fast (est 3.0s, grok, $0.5/Mtok)',
    }));
  });

  it('aggregate latency (any task type) is used when the task type has no data', async () => {
    const sb = emptyScoreboard();
    sb.recordOutcome({
      at: '2026-06-26T00:00:00.000Z',
      taskType: 'code', // different task type than the query
      model: 'gemma4:31b',
      provider: 'ollama',
      won: true,
      quality: 0.9,
      latencyMs: 800,
      costUsd: 0,
    });
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      localOnly: true,
      candidates: [GEMMA_31B, QWEN_7B],
      scoreboard: sb,
    });
    expect(sel?.model).toBe('gemma4:31b'); // 800ms measured (cross-task) < qwen heuristic
    expect(sel?.measured).toBe(true);
  });

  it('capability floor: never picks a vision-only or embedding model for chat', async () => {
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      localOnly: true,
      // moondream (1B vision) + embed would "win" on size — must be filtered out.
      candidates: [MOONDREAM, EMBED, QWEN_7B],
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('qwen2.5:7b-instruct');
  });

  it('requireToolCalling drops models without that strength', async () => {
    const noTools: LlmCandidate = { ...QWEN_7B, model: 'weirdmodel', strengths: ['french'] };
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      requireToolCalling: true,
      candidates: [noTools, GROK_FAST],
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('grok-3-fast');
  });

  it('freeOnly checks both catalogue rates', async () => {
    const model = 'pricing-fixture';
    const options = {
      freeOnly: true,
      scoreboard: emptyScoreboard(),
      candidates: [{ ...GROK_FAST, model, costInputUsdPerMtok: 0 }],
    };
    try {
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 0, outputPerMillion: 20 } });
      expect(getModelPricing(model).outputPerMillion).toBe(20);
      expect(await selectFastestModel('Bonjour', options)).toBeNull();
      installCataloguePriceOverlays({ [model]: { inputPerMillion: 0, outputPerMillion: 0 } });
      expect((await selectFastestModel('Bonjour', options))?.model).toBe(model);
    } finally {
      installCataloguePriceOverlays(null);
    }
  });

  it('freeOnly excludes paid cloud models', async () => {
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      freeOnly: true,
      candidates: [GROK_FAST, QWEN_7B], // grok nominal $0.5 → excluded
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('qwen2.5:7b-instruct');
  });

  it('returns null when no candidate qualifies', async () => {
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      candidates: [MOONDREAM, EMBED], // both fail the chat floor
      scoreboard: emptyScoreboard(),
    });
    expect(sel).toBeNull();
  });

  it('drops candidates with no apiKey', async () => {
    const noKey: LlmCandidate = { ...QWEN_7B, apiKey: undefined };
    const sel = await selectFastestModel('Bonjour', {
      taskType: 'french',
      candidates: [noKey, GROK_FAST],
      scoreboard: emptyScoreboard(),
    });
    expect(sel?.model).toBe('grok-3-fast');
  });
});
