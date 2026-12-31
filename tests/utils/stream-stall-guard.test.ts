/**
 * stream-stall-guard — real tests: a healthy stream passes through, a stalled
 * stream fails fast with LlmStallError (and closes the source), the guard can
 * be disabled, and the env resolver parses budgets.
 */
import { describe, expect, it } from 'vitest';
import {
  LlmStallError,
  resolveFirstTokenStallTimeoutMs,
  resolveInterChunkStallTimeoutMs,
  resolveStallTimeoutMs,
  withStallGuard,
} from '../../src/utils/stream-stall-guard.js';

async function* healthy(): AsyncGenerator<string> {
  yield 'a';
  yield 'b';
}

function stalled(): AsyncIterable<string> & { closed: boolean } {
  const obj = {
    closed: false,
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<string>>(() => {
            /* never resolves — the backend went silent */
          }),
        return: async () => {
          obj.closed = true;
          return { done: true as const, value: undefined };
        },
      };
    },
  };
  return obj;
}

describe('withStallGuard', () => {
  it('passes a healthy stream through untouched', async () => {
    const chunks: string[] = [];
    for await (const c of withStallGuard(healthy(), 5000)) chunks.push(c);
    expect(chunks).toEqual(['a', 'b']);
  });

  it('fails fast on a silent stream and closes the source', async () => {
    const source = stalled();
    const started = Date.now();
    await expect(async () => {
      for await (const c of withStallGuard(source, 120)) void c;
    }).rejects.toThrow(LlmStallError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(source.closed).toBe(true);
  });

  it('is disabled when the budget is <= 0', async () => {
    const chunks: string[] = [];
    for await (const c of withStallGuard(healthy(), 0)) chunks.push(c);
    expect(chunks).toEqual(['a', 'b']);
  });
});

describe('resolveStallTimeoutMs', () => {
  it('defaults to 120s, honours the env var, tolerates garbage', () => {
    expect(resolveStallTimeoutMs({})).toBe(120_000);
    expect(resolveStallTimeoutMs({ CODEBUDDY_LLM_STALL_TIMEOUT_MS: '30000' })).toBe(30_000);
    expect(resolveStallTimeoutMs({ CODEBUDDY_LLM_STALL_TIMEOUT_MS: '0' })).toBe(0);
    expect(resolveStallTimeoutMs({ CODEBUDDY_LLM_STALL_TIMEOUT_MS: 'nope' })).toBe(120_000);
  });
});

describe('resolveFirstTokenStallTimeoutMs', () => {
  const local = { CODEBUDDY_PROVIDER: 'ollama' };

  it('is max(120s, tokens × 200ms) capped at 20 min on a local runtime', () => {
    expect(resolveFirstTokenStallTimeoutMs(0, local)).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(100, local)).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(5604, local)).toBe(1_120_800);
    expect(resolveFirstTokenStallTimeoutMs(1_000_000, local)).toBe(20 * 60 * 1000);
  });

  it('keeps the plain 120s window for cloud providers and unset env (no regression)', () => {
    expect(resolveFirstTokenStallTimeoutMs(5604, {})).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(5604, { CODEBUDDY_PROVIDER: 'gemini' })).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(1_000_000, { CODEBUDDY_PROVIDER: 'chatgpt-oauth' })).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(5604, { CODEBUDDY_PROVIDER: 'xai', OLLAMA_HOST: 'http://127.0.0.1:11434' })).toBe(120_000);
  });

  it('gives adaptive budget when targetIsLocal is true despite cloud origin, keeps 120s without fallback', () => {
    const cloud = { CODEBUDDY_PROVIDER: 'chatgpt' };
    // Origine cloud + cible ollama => budget adaptatif
    expect(resolveFirstTokenStallTimeoutMs(5604, cloud, { targetIsLocal: true })).toBe(1_120_800);
    // Origine cloud sans bascule => 120 s (non-régression du trou B de VERIF-HEADLESS)
    expect(resolveFirstTokenStallTimeoutMs(5604, cloud, { targetIsLocal: false })).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(5604, cloud)).toBe(120_000);
  });

  it('honours CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN and CODEBUDDY_STALL_MAX_MS', () => {
    expect(resolveFirstTokenStallTimeoutMs(100, {
      ...local, CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN: '50',
    })).toBe(120_000);
    expect(resolveFirstTokenStallTimeoutMs(4000, {
      ...local, CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN: '50',
    })).toBe(200_000);
    expect(resolveFirstTokenStallTimeoutMs(5604, {
      ...local, CODEBUDDY_STALL_MAX_MS: '300000',
    })).toBe(300_000);
  });
});

// Relecture « première heure » (16/10/2026) : Ollama met en tampon les jetons
// d'un appel d'outil et n'envoie rien avant la fin de l'appel (sonde : 226,8 s
// de silence puis un seul fragment pour 1 519 jetons). Après un premier fragment
// visible, 120 s de silence faisaient lever le garde, puis le réessai était
// refusé (D2) : la tâche de code s'arrêtait en sortie 1 au milieu d'une écriture.
describe('resolveInterChunkStallTimeoutMs', () => {
  it('keeps the 120 s window for cloud targets and honours the env var', () => {
    expect(resolveInterChunkStallTimeoutMs({}, { targetIsLocal: false })).toBe(120_000);
    expect(resolveInterChunkStallTimeoutMs({ CODEBUDDY_PROVIDER: 'chatgpt' })).toBe(120_000);
    expect(resolveInterChunkStallTimeoutMs({ CODEBUDDY_LLM_STALL_TIMEOUT_MS: '30000' }, { targetIsLocal: false })).toBe(30_000);
  });

  it('gives local runtimes a 10 min window between chunks by default', () => {
    expect(resolveInterChunkStallTimeoutMs({}, { targetIsLocal: true })).toBe(600_000);
    expect(resolveInterChunkStallTimeoutMs({ CODEBUDDY_PROVIDER: 'ollama' })).toBe(600_000);
  });

  it('honours CODEBUDDY_LOCAL_STALL_TIMEOUT_MS and never goes below the general window', () => {
    expect(resolveInterChunkStallTimeoutMs({ CODEBUDDY_LOCAL_STALL_TIMEOUT_MS: '900000' }, { targetIsLocal: true })).toBe(900_000);
    expect(resolveInterChunkStallTimeoutMs({
      CODEBUDDY_LOCAL_STALL_TIMEOUT_MS: '1000', CODEBUDDY_LLM_STALL_TIMEOUT_MS: '30000',
    }, { targetIsLocal: true })).toBe(30_000);
  });

  it('stays disabled when the guard is disabled', () => {
    expect(resolveInterChunkStallTimeoutMs({ CODEBUDDY_LLM_STALL_TIMEOUT_MS: '0' }, { targetIsLocal: true })).toBe(0);
  });
});

describe('withStallGuard first-token window', () => {
  it('uses the longer first-token budget then the 120s gap', async () => {
    async function* delayedFirst(): AsyncGenerator<string> {
      await new Promise((resolve) => setTimeout(resolve, 80));
      yield 'a';
      yield 'b';
    }
    const chunks: string[] = [];
    for await (const c of withStallGuard(delayedFirst(), 30, { firstTokenTimeoutMs: 500 })) {
      chunks.push(c);
    }
    expect(chunks).toEqual(['a', 'b']);
  });

  it('still fails when the first token exceeds the adaptive budget', async () => {
    const source = stalled();
    await expect(async () => {
      for await (const c of withStallGuard(source, 5_000, { firstTokenTimeoutMs: 80 })) void c;
    }).rejects.toThrow(LlmStallError);
    expect(source.closed).toBe(true);
  });
});
