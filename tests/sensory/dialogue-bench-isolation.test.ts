import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoScratchRoot } from '../helpers/tmp.js';
import { describe, expect, it } from 'vitest';

describe('isolation du banc vocal', () => {
  it.skipIf(process.platform === 'win32')('a readiness failure cannot reach Pocket/uvx or a local TTS server', context => {
    for (const [bin, arg] of [['espeak-ng', '--version'], ['ffmpeg', '-version']] as const) {
      const probe = spawnSync(bin, [arg], { encoding: 'utf8', timeout: 5000 });
      if (probe.status !== 0) context.skip(`${bin} indisponible : ${probe.error?.message ?? probe.stderr}`);
    }
    const root = mkdtempSync(join(repoScratchRoot(process.cwd()), 'dialogue-bench-fault-'));
    try {
      // The bench enforces an isolated _qa/.../home; keep it inside this fixture.
      const home = join(root, '_qa', 'home'), bin = join(root, 'bin'), model = join(root, 'model');
      for (const dir of [home, bin, model]) mkdirSync(dir, { recursive: true });
      for (const name of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) writeFileSync(join(model, name), 'fixture');
      const marker = join(root, 'unexpected-launcher');
      for (const name of ['uvx', 'pocket-tts', 'pip', 'pip3']) {
        writeFileSync(join(bin, name), `#!/bin/sh\nprintf attempted > '${marker}'\nexit 1\n`, { mode: 0o755 });
      }
      const stt = join(bin, 'fake-stt');
      // One direct child, no shell/sleep grandchild left behind after the timeout.
      writeFileSync(stt, `#!${process.execPath}\nsetTimeout(() => {}, 5000);\n`, { mode: 0o755 });
      const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/voice-bench/dialogue-stages.ts',
        '--output', join(root, 'run'), '--tts', 'espeak', '--audio', 'none'], {
        // Input WAV preparation also runs in this process, before the 1 ms readiness check.
        encoding: 'utf8', timeout: 45_000,
        env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`,
          CODEBUDDY_SPEECH_ENGINE: 'sherpa-rs', CODEBUDDY_SPEECH_LANG: 'fr', CODEBUDDY_SPEECH_WORKER: 'true',
          CODEBUDDY_PARAKEET_MODEL_DIR: model, BUDDY_SENSE_STT_MODEL_DIR: model,
          CODEBUDDY_SPEECH_STT_BIN: stt, CODEBUDDY_SPEECH_WORKER_READY_TIMEOUT_MS: '1',
          CODEBUDDY_SENSORY_SPEAK_MODEL: 'unreachable-fixture', CODEBUDDY_SENSORY_SPEAK_BASE_URL: 'http://127.0.0.1:9/v1' },
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(1);
      const summaryPath = join(root, 'run/summary.json');
      expect(existsSync(summaryPath), result.stderr).toBe(true);
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
      const rows = JSON.parse(readFileSync(join(root, 'run/results.json'), 'utf8'));
      expect(summary).toMatchObject({ attempted: 1, successful: 0, renders: 0 });
      expect(rows).toMatchObject([{ sttFailed: true, timedOut: false, ok: false }]);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(home, '.cache/uv'))).toBe(false);
      expect(existsSync(join(home, '.cache/huggingface'))).toBe(false);
      if (process.env.CODEBUDDY_BENCH_TEST_PROOF) {
        writeFileSync(process.env.CODEBUDDY_BENCH_TEST_PROOF, JSON.stringify({
          exitCode: result.status, summary, rows, installerInvoked: false, uvCacheCreated: false,
          // Keep the real numeric/diagnostic output; never any user transcript.
          stdout: result.stdout, stderr: result.stderr,
        }, null, 2));
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});
