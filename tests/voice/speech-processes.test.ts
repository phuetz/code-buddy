import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSpeechAdapters, runSpeechCommand } from '../../src/voice/speech-adapters.js';
import { SpeechService } from '../../src/voice/speech-service.js';

const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('process did not reach the expected state');
};
describe('speech process lifecycle with real subprocesses, no audio device', () => {
  it('cancels and reaps a live child before the runner rejects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'speech-process-test-'));
    try {
      const script = join(dir, 'wait.cjs'); const pidFile = join(dir, 'pid');
      await writeFile(script, "require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);");
      const abort = new AbortController();
      const running = runSpeechCommand(process.execPath, [script, pidFile], { signal: abort.signal, remainingMs: () => 1000 });
      // Attach the rejection assertion before cancelling the child.
      const result = running.catch(error => error);
      await waitFor(async () => readFile(pidFile).then(() => true, () => false));
      const pid = Number(await readFile(pidFile, 'utf8'));
      const reason = new Error('cancelled');
      // signal.reason is only assigned at abort time.
      abort.abort(reason);
      await expect(running).rejects.toBe(reason);
      expect(await result).toBe(reason);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('an absent principal and fallback produce a structured visible error', async () => {
    vi.stubEnv('CODEBUDDY_POCKET_BIN', '/missing-speech-test/pocket');
    vi.stubEnv('CODEBUDDY_PIPER_BIN', '/missing-speech-test/piper');
    vi.stubEnv('CODEBUDDY_TTS_VOICE', 'test.onnx');
    const service = new SpeechService(createSpeechAdapters(), () => {});
    try {
      await expect(service.synthesize('bonjour', { engine: 'pocket' })).rejects.toMatchObject({ code: 'ALL_ENGINES_FAILED', attempts: [{ engine: 'pocket', cause: expect.stringContaining('ENOENT') }, { engine: 'piper', cause: expect.stringContaining('ENOENT') }] });
    } finally { service.close(); vi.unstubAllEnvs(); }
  });
  it('does not overwrite an existing file and removes publication residue', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'speech-output-test-'));
    const target = join(dir, 'keep.wav');
    const adapters = createSpeechAdapters();
    adapters.tts.piper = async () => Buffer.alloc(64);
    const service = new SpeechService(adapters, () => {});
    try {
      await writeFile(target, 'existing');
      await expect(service.renderFile('bonjour', { engine: 'piper', outputPath: target })).rejects.toMatchObject({ code: 'OUTPUT_FAILED' });
      expect(await readFile(target, 'utf8')).toBe('existing');
      expect(await readdir(dir)).toEqual(['keep.wav']);
    } finally { service.close(); await rm(dir, { recursive: true, force: true }); }
  });
});
