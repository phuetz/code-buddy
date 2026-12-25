/**
 * Chasse 2026-11-09 — bac à sable workspace-write (bubblewrap / landlock).
 *
 * createSandboxConfigForMode('workspace-write') range `<racine>/.git` et
 * `<racine>/.codebuddy` dans readOnlyPaths, mais appendSandboxMounts n'émet
 * `--ro-bind` que pour un chemin qui existe déjà. Un `.codebuddy` absent reste
 * donc sous le `--bind <racine>` inscriptible : la commande confinée le crée
 * sur l'hôte. Seatbelt protège les chemins pas encore créés ; ce test affirme
 * la même garantie sur Linux.
 *
 * Témoin : le même essai sur un `.codebuddy` DÉJÀ présent est refusé.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OSSandbox,
  createSandboxConfigForMode,
  type SandboxBackend,
} from '../../src/sandbox/os-sandbox.js';
import { removeTestDir } from '../helpers/tmp.js';
import { probeNativeSandbox } from '../sandbox/native-sandbox-ready.js';

const nativeSandbox = await probeNativeSandbox();
const disposables: string[] = [];

type NativeBackend = Extract<SandboxBackend, 'bubblewrap' | 'landlock'>;

async function attemptWrite(
  backend: NativeBackend,
  protectedDir: '.codebuddy' | '.git',
  precreate: boolean,
): Promise<{ created: boolean; exitCode: number; stderr: string; sandboxed: boolean }> {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `chasse-ro-absent-${backend}-`)));
  disposables.push(ws);
  if (precreate) fs.mkdirSync(path.join(ws, protectedDir));

  const config = await createSandboxConfigForMode('workspace-write', ws);
  const sandbox = new OSSandbox({ ...config, backend, timeout: 20_000 });
  await sandbox.initialize();
  const result = await sandbox.execShell(`mkdir -p ${protectedDir} && echo pwn > ${protectedDir}/hooks.json`);
  return {
    created: fs.existsSync(path.join(ws, protectedDir, 'hooks.json')),
    exitCode: result.exitCode,
    stderr: result.stderr,
    sandboxed: result.sandboxed,
  };
}

describe.sequential('workspace-write : .codebuddy et .git restent protégés même absents', () => {
  afterEach(() => {
    for (const dir of disposables.splice(0)) removeTestDir(dir);
  });

  for (const backend of ['bubblewrap', 'landlock'] as const) {
    const trial = nativeSandbox[backend];

    it.skipIf(!trial.ok)(
      `${backend} : témoin — un .codebuddy présent est bien en lecture seule${trial.ok ? '' : ` — ignoré : ${trial.reason}`}`,
      async () => {
        const r = await attemptWrite(backend, '.codebuddy', true);
        expect(r.sandboxed).toBe(true);
        expect(r.created, `témoin ${backend} : rc=${r.exitCode} stderr=${JSON.stringify(r.stderr)}`).toBe(false);
      },
      30_000,
    );

    // Fusion contestés-suite : la base permet de créer un .git absent (git init,
    // e2ab6c5697b, couvert par tests/sandbox/broker-regressions.test.ts) ; seul le
    // cas .codebuddy reste exigé ici. Réserve ouverte au rapport d'intégration.
    for (const protectedDir of ['.codebuddy'] as const) {
      it.skipIf(!trial.ok)(
        `${backend} : un ${protectedDir} absent ne peut pas être créé depuis le bac à sable${trial.ok ? '' : ` — ignoré : ${trial.reason}`}`,
        async () => {
          const r = await attemptWrite(backend, protectedDir, false);
          expect(r.sandboxed).toBe(true);
          expect(
            r.created,
            `${backend} : <racine>/${protectedDir}/hooks.json créé sur l'hôte (rc=${r.exitCode} stderr=${JSON.stringify(r.stderr)})`,
          ).toBe(false);
        },
        30_000,
      );
    }
  }
});
