/**
 * G3 — un test qui lance le vrai CLI (`node tsx/dist/cli.mjs src/index.ts …`).
 *
 * Deux défauts mesurés le 24/11/2026 :
 * - tsx exécute le CLI dans un processus node ENFANT. `child.kill('SIGKILL')` ne tue que
 *   le parent tsx : l'enfant survit, continue d'écrire dans le HOME de la fixture après
 *   son nettoyage (restes dans `_qa/`, C3) et consomme du CPU au détriment des tests
 *   suivants. Le CLI est donc lancé dans son propre groupe de processus, tué en entier.
 * - Les gardes fixes de 30 et 45 s étaient calibrées sur une machine au repos : un CLI
 *   headless démarre en 5 à 9 s (cache tsx chaud), 10 à 17 s à froid, et a dépassé 45 s
 *   sous la suite complète (6 forks, charge 25 à 30). La garde ne sert qu'à détecter un
 *   blocage : elle est donc large, et le délai Vitest du test la couvre avec une marge
 *   pour le nettoyage.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Garde d'un CLI lancé par un test : au-delà, il est considéré comme bloqué. */
export const CLI_DEADLINE_MS = 100_000;
/** Délai Vitest d'un test qui lance un CLI : la garde plus le nettoyage. */
export const CLI_TEST_TIMEOUT_MS = CLI_DEADLINE_MS + 20_000;

/** Options de spawn qui placent le CLI dans son propre groupe (hors Windows). */
export function inOwnProcessGroup<T extends SpawnOptions>(options: T): T & { detached: boolean } {
  return { ...options, detached: process.platform !== 'win32' };
}

/** Tue le groupe du CLI (parent tsx et enfant node) ; sous Windows, le seul processus lancé. */
export function killCliGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Groupe déjà vide : rien à tuer.
      return;
    }
  }
  child.kill(signal);
}

export async function runCliWithFileOutput(
  args: string[],
  { cwd, env, outputDir, deadlineMs = CLI_DEADLINE_MS }: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    outputDir: string;
    deadlineMs?: number;
  },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const stdoutPath = path.join(outputDir, 'cli.stdout');
  const stderrPath = path.join(outputDir, 'cli.stderr');
  const stdoutFd = openSync(stdoutPath, 'w');
  let stderrFd: number | undefined;
  try {
    // The managed Linux environment can discard output on Node-created socketpairs.
    stderrFd = openSync(stderrPath, 'w');
    const child = spawn(process.execPath, args, inOwnProcessGroup({
      cwd, env, stdio: ['ignore', stdoutFd, stderrFd],
    }));
    const deadline = setTimeout(() => killCliGroup(child), deadlineMs);
    try {
      const [exitCode] = await once(child, 'close');
      return {
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        stdout: readFileSync(stdoutPath, 'utf8'),
        stderr: readFileSync(stderrPath, 'utf8'),
      };
    } finally {
      clearTimeout(deadline);
    }
  } finally {
    if (stderrFd !== undefined) closeSync(stderrFd);
    closeSync(stdoutFd);
  }
}
