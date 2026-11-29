/**
 * Chasse aux bugs du 9/11 — zone securite.
 *
 * En WritePolicy `strict` (imposé par `buddy dev`), une redirection de stdout
 * vers un fichier du workspace est une écriture qui doit passer par apply_patch.
 * Ajouter `2>/dev/null` (stderr jeté) ne doit pas changer ce verdict.
 * Témoins : `npm test 2>/dev/null` reste une commande en lecture seule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runStoreEmit } = vi.hoisted(() => ({ runStoreEmit: vi.fn() }));

vi.mock('../../src/observability/run-store.js', () => ({
  RunStore: {
    getInstance: () => ({ emit: runStoreEmit }),
  },
}));

import { WritePolicy, isShellWriteCommand } from '../../src/security/write-policy.js';

describe('WritePolicy strict : 2>/dev/null ne masque pas une redirection de stdout', () => {
  beforeEach(() => {
    WritePolicy.resetInstance();
  });

  afterEach(() => {
    WritePolicy.resetInstance();
  });

  it('témoins : la redirection seule est détectée, stderr seul vers /dev/null ne l’est pas', () => {
    expect(isShellWriteCommand('ls > a.txt')).toBe(true);
    expect(isShellWriteCommand('npm test 2>/dev/null')).toBe(false);
  });

  it('isShellWriteCommand détecte la redirection de stdout malgré 2>/dev/null', () => {
    expect(isShellWriteCommand('node gen.js > src/out.js 2>/dev/null')).toBe(true);
    expect(isShellWriteCommand('git log > history.txt 2>/dev/null')).toBe(true);
  });

  it('gateShell en mode strict refuse l’écriture par redirection suivie de 2>/dev/null', async () => {
    const policy = WritePolicy.getInstance();
    policy.setMode('strict');
    const result = await policy.gateShell('node gen.js > src/out.js 2>/dev/null');
    expect(result.allowed).toBe(false);
    expect(result.requiresPatch).toBe(true);
  });
});
