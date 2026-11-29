/**
 * Chasse aux bugs 2026-11-09 — outils-racine-k-z
 *
 * `ProcessTool.poll()` traite toute exception de `process.kill(pid, 0)` comme
 * « processus absent ». Or EPERM signifie : le processus EXISTE mais n'est pas
 * signalable par l'utilisateur courant. Seul ESRCH veut dire « absent ».
 *
 * Ce test affirme le comportement CORRECT : il doit échouer sur le code actuel.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessTool } from '../../src/tools/process-tool.js';

function nodeKillError(code: 'EPERM' | 'ESRCH'): NodeJS.ErrnoException {
  // Forme exacte de l'erreur levée par Node (code, errno, syscall).
  const err = new Error(`kill ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  err.errno = code === 'EPERM' ? -1 : -3;
  err.syscall = 'kill';
  return err;
}

describe('ProcessTool.poll — EPERM n’est pas « not running »', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('un processus vivant d’un autre utilisateur (EPERM) n’est pas déclaré arrêté', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw nodeKillError('EPERM');
    });

    const result = await new ProcessTool().poll(1);

    expect(result.success).toBe(true);
    expect(result.output).not.toContain('is not running');
    expect(result.output).toContain('Process 1 is running');
  });

  it('témoin : ESRCH reste « not running »', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw nodeKillError('ESRCH');
    });

    const result = await new ProcessTool().poll(424242);

    expect(result.output).toBe('Process 424242 is not running');
  });

  // Chaîne réelle, sans mock : PID 1 existe toujours sous Linux et n'est pas
  // signalable par un utilisateur non root (kill(1, 0) → EPERM).
  it.skipIf(
    process.platform !== 'linux' || (typeof process.getuid === 'function' && process.getuid() === 0),
  )('réel : poll(1) en non-root déclare le PID 1 vivant', async () => {
    const result = await new ProcessTool().poll(1);

    expect(result.output).not.toContain('is not running');
  });
});
