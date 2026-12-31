/**
 * Chasse aux bugs 9/11 — zone contexte-memoire.
 *
 * `buddy -p` pose CODEBUDDY_HEADLESS=true et CODEBUDDY_HEADLESS_ONESHOT=true
 * (src/index.ts) pour qu'une exécution one-shot ne laisse rien dans
 * `.codebuddy/` du projet (src/utils/headless-project-state.ts, commit
 * ec7ee83ae1). La boucle de snapshot périodique de ContextManagerV2, démarrée
 * à chaque construction de CodeBuddyAgent, doit respecter la même règle.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

function msg(role: 'user' | 'assistant', content: string): CodeBuddyMessage {
  return { role, content } as CodeBuddyMessage;
}

function conversation(): CodeBuddyMessage[] {
  return [
    msg('user', 'Migre le schéma de la base'),
    msg('assistant', 'Je lis les migrations existantes.'),
    msg('user', 'Vérifie aussi le FTS'),
    msg('assistant', 'Migration 3 appliquée, FTS reconstruit.'),
    msg('user', 'Ajoute un index'),
    msg('assistant', 'Index ajouté.'),
  ];
}

describe('snapshot de contexte en mode headless one-shot', () => {
  let workDir: string;
  let manager: ContextManagerV2;

  beforeEach(() => {
    workDir = makeTmpDir('snap-headless-');
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_HEADLESS_ONESHOT', 'true');
    vi.stubEnv('CODEBUDDY_HEADLESS_PROJECT_STATE', '');
    vi.useFakeTimers();
    manager = new ContextManagerV2({ model: 'gpt-4o' });
  });

  afterEach(() => {
    manager.stopPeriodicSnapshot();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    removeTestDir(workDir);
  });

  it('la boucle périodique n\'écrit rien sous .codebuddy du projet', () => {
    manager.startPeriodicSnapshot(() => conversation(), 50, workDir);
    vi.advanceTimersByTime(60);

    expect(
      existsSync(join(workDir, '.codebuddy', 'context-snapshot.json')),
      'context-snapshot.json écrit dans le projet pendant un buddy -p',
    ).toBe(false);
    expect(existsSync(join(workDir, '.codebuddy'))).toBe(false);
  });

  it('CODEBUDDY_HEADLESS_PROJECT_STATE=true rétablit l\'écriture (témoin)', () => {
    vi.stubEnv('CODEBUDDY_HEADLESS_PROJECT_STATE', 'true');
    manager.startPeriodicSnapshot(() => conversation(), 50, workDir);
    vi.advanceTimersByTime(60);

    expect(existsSync(join(workDir, '.codebuddy', 'context-snapshot.json'))).toBe(true);
  });
});
