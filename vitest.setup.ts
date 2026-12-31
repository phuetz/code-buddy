import { vi } from 'vitest';

// Isolation du HOME et de CODEBUDDY_HOME : voir tests/setup/home-isolation.ts, chargé AVANT ce
// fichier (premier setupFiles) pour que HOME soit jetable avant tout import de module.

// An inherited Ollama host wins provider detection, and XAI_API_KEY still
// authenticates embeddings when a test unsets GROK_API_KEY. Start offline
// fixtures before module imports, without changing opt-in live integrations.
if (process.env.RUN_REAL_TESTS !== '1' && process.env.RUN_REAL_TESTS !== 'true') {
  for (const name of [
    'OLLAMA_HOST', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'OLLAMA_API_KEY',
    'GROK_API_KEY', 'GROK_BASE_URL', 'GROK_MODEL',
    'XAI_API_KEY', 'XAI_BASE_URL', 'XAI_MODEL',
  ]) delete process.env[name];
}

// Phase-4 CKG default is rust-if-binary. Keep the Vitest suite on the in-process
// TS path unless a test explicitly sets CODEBUDDY_CKG_ENGINE=rust|auto.
if (process.env.CODEBUDDY_CKG_ENGINE === undefined) {
  process.env.CODEBUDDY_CKG_ENGINE = 'ts';
}

// Mimic Jest's global object for easier migration
const jestMock = {
  fn: vi.fn,
  mock: vi.mock,
  unmock: vi.unmock,
  doMock: vi.doMock,
  spyOn: vi.spyOn,
  clearAllMocks: vi.clearAllMocks,
  resetAllMocks: vi.resetAllMocks,
  restoreAllMocks: vi.restoreAllMocks,
  useFakeTimers: vi.useFakeTimers,
  useRealTimers: vi.useRealTimers,
  setSystemTime: vi.setSystemTime,
  advanceTimersByTime: vi.advanceTimersByTime,
  runAllTimers: vi.runAllTimers,
  requireActual: vi.importActual,
  isolateModules: vi.isolateModules,
  resetModules: vi.resetModules,
  mocked: vi.mocked,
  setTimeout: (timeout: number) => vi.setConfig({ testTimeout: timeout }),
  isMockFunction: vi.isMockFunction,
};

// @ts-expect-error: Mocking globalThis.jest for compatibility
globalThis.jest = jestMock;
