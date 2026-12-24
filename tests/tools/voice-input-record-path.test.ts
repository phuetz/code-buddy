import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordAudio } from '../../src/tools/voice-input.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

describe.skipIf(process.platform === 'win32')('recordAudio en arrêt manuel', () => {
  let dir = '';
  afterEach(async () => {
    vi.unstubAllEnvs();
    process.stdin.removeAllListeners('data');
    process.stdin.pause();
    if (dir) await removeTestDir(dir);
  });

  it('enregistre dans le fichier renvoyé, même quand le chemin contient un zéro', async () => {
    dir = makeTmpDir('rec-0-', repoScratchRoot(repoRoot));
    const log = join(dir, 'args.txt');
    // Faux `rec` : écrit son 2e argument (le fichier demandé) sans toucher au micro.
    writeFileSync(join(dir, 'rec'), `#!/bin/sh\nprintf '%s' "$2" > "${log}"\nprintf 'RIFF' > "$2"\n`);
    chmodSync(join(dir, 'rec'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    const target = join(dir, 'clip-100.wav');

    const result = await recordAudio(0, target);

    expect(result).toBe(target);
    expect(readFileSync(log, 'utf8')).toBe(target);
    expect(existsSync(result)).toBe(true);
  });

  it('Entrée arrête l’enregistreur lui-même, qui finalise son fichier', async () => {
    dir = makeTmpDir('rec-stop-', repoScratchRoot(repoRoot));
    const pidFile = join(dir, 'pid');
    const target = join(dir, 'clip.wav');
    // Faux `rec` : enregistre jusqu'à SIGINT, puis finalise comme sox. Borné à 10 s.
    writeFileSync(
      join(dir, 'rec'),
      `#!/bin/sh\ntrap 'printf fini > "$2"; exit 0' INT\necho $$ > "${pidFile}"\ni=0; while [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done\n`,
    );
    chmodSync(join(dir, 'rec'), 0o755);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);

    const recording = recordAudio(0, target);
    await vi.waitFor(() => expect(readFileSync(pidFile, 'utf8').trim()).not.toBe(''), { timeout: 5000 });
    const pid = Number(readFileSync(pidFile, 'utf8'));
    process.stdin.emit('data', Buffer.from('\n'));

    try {
      await expect(recording).resolves.toBe(target);
      expect(readFileSync(target, 'utf8')).toBe('fini');
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2000 });
    } finally {
      // Si la garde échoue, ne pas laisser notre faux enregistreur derrière.
      try { process.kill(pid, 'SIGKILL'); } catch { /* déjà arrêté */ }
    }
  }, 20_000);
});
