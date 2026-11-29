import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const engines = vi.hoisted(() => ({ voicebox: vi.fn(), pocket: vi.fn(), piper: vi.fn(), encode: vi.fn() }));
vi.mock('../../src/voice/speech-adapters.js', () => ({
  createSpeechAdapters: () => ({ tts: engines, stt: {} }),
  runSpeechCommand: engines.encode,
}));

import { logger } from '../../src/utils/logger.js';
import { renderSpeechFile } from '../../src/voice/speech-service.js';

const diagnostics = () => vi.mocked(logger.warn).mock.calls
  .map(([line]) => String(line))
  .filter(line => line.startsWith('[speech-contract] '))
  .map(line => JSON.parse(line.slice('[speech-contract] '.length)) as { code: string });

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'info').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('one speech-file operation, one budget and one terminal diagnostic', () => {
  it('reports a timeout once as DEADLINE_EXCEEDED, never as a user cancellation', async () => {
    let cancelled = false;
    engines.pocket.mockImplementation((_text: string, context: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      context.signal.addEventListener('abort', () => { cancelled = true; reject(context.signal.reason); }, { once: true });
    }));
    await expect(renderSpeechFile('bonjour', { engine: 'pocket', timeoutMs: 60 }))
      .rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED' });
    expect(cancelled).toBe(true);
    expect(engines.piper).not.toHaveBeenCalled();
    expect(diagnostics().map(d => d.code)).toEqual(['DEADLINE_EXCEEDED']);
  });

  it('retains the principal failure when the fallback exhausts the same deadline', async () => {
    engines.voicebox.mockRejectedValue(new Error('principal failed'));
    engines.pocket.mockImplementation(() => new Promise(() => {}));
    await expect(renderSpeechFile('bonjour', { engine: 'voicebox', timeoutMs: 60 }))
      .rejects.toMatchObject({
        code: 'DEADLINE_EXCEEDED',
        attempts: [{ engine: 'voicebox', status: 'failed', cause: 'principal failed' }],
      });
    expect(engines.piper).not.toHaveBeenCalled();
    expect(diagnostics().map(d => d.code)).toEqual(['DEADLINE_EXCEEDED']);
  });

  it('reports a user cancellation exactly once and preserves completed failures', async () => {
    engines.voicebox.mockRejectedValue(new Error('principal failed'));
    const abort = new AbortController();
    engines.pocket.mockImplementation(() => {
      queueMicrotask(() => abort.abort());
      return new Promise(() => {});
    });
    await expect(renderSpeechFile('bonjour', { engine: 'voicebox', signal: abort.signal }))
      .rejects.toMatchObject({
        code: 'CANCELLED',
        attempts: [{ engine: 'voicebox', status: 'failed', cause: 'principal failed' }],
      });
    expect(engines.piper).not.toHaveBeenCalled();
    expect(diagnostics().map(d => d.code)).toEqual(['CANCELLED']);
  });

  it('keeps encoding inside the file deadline without retrying an engine', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'speech-encoding-budget-'));
    engines.piper.mockResolvedValue(Buffer.alloc(64));
    engines.encode.mockImplementation((_command: string, _args: string[], context: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
    }));
    try {
      await expect(renderSpeechFile('bonjour', { engine: 'piper', format: 'ogg', outputPath: join(dir, 'note.ogg'), timeoutMs: 500 }))
        .rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED', attempts: [{ engine: 'piper', status: 'ok' }] });
      expect(engines.encode).toHaveBeenCalledTimes(1);
      expect(engines.piper).toHaveBeenCalledTimes(1);
      expect(engines.pocket).not.toHaveBeenCalled();
      expect(await readdir(dir)).toEqual([]);
      expect(diagnostics().map(d => d.code)).toEqual(['DEADLINE_EXCEEDED']);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
