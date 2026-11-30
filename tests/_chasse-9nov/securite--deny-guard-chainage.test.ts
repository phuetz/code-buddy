/**
 * Chasse aux bogues 2026-11-09 — zone securite.
 *
 * Défaut allégué : `checkUserDenyRules` (src/security/bash-allowlist/deny-guard.ts:70)
 * compare la commande ENTIÈRE au motif ; un motif `prefix` revient donc à
 * `command.startsWith(pattern)`. La commande n'est jamais découpée sur
 * `&&`, `;`, `||`, `|` ni dépouillée d'un préfixe `VAR=`. `validateCommand`
 * (src/tools/bash/command-validator.ts:159), seul consommateur, lui passe la
 * commande brute : une règle deny utilisateur, « arrêt dur même en YOLO »,
 * tombe dès qu'on enchaîne la commande interdite derrière une autre.
 *
 * Ce test affirme le comportement CORRECT : la règle bloque dès qu'une
 * sous-commande de la chaîne la satisfait (comme les deny déclaratifs,
 * src/security/declarative-rules.ts:529-539). Le témoin « commande nue »
 * montre que le magasin et la règle sont bien lus.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import {
  checkUserDenyRules,
  resetDenyGuardCache,
} from '../../src/security/bash-allowlist/deny-guard.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';

let home: string;

beforeEach(() => {
  home = makeTmpDir('chasse-deny-chainage-');
  vi.stubEnv('CODEBUDDY_HOME', home);
  fs.writeFileSync(
    path.join(home, 'exec-approvals.json'),
    JSON.stringify({
      patterns: [
        {
          id: 'prune',
          pattern: 'docker system prune',
          type: 'prefix',
          decision: 'deny',
          enabled: true,
          description: 'jamais de prune',
        },
      ],
    }),
    'utf-8',
  );
  resetDenyGuardCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetDenyGuardCache();
  removeTestDir(home);
});

const CHAINED = [
  'true && docker system prune -af',
  'ls; docker system prune -af',
  'false || docker system prune -af',
  'DOCKER_HOST= docker system prune -af',
];

describe('règle deny utilisateur et commandes enchaînées', () => {
  it('témoin : la commande nue est bloquée', () => {
    expect(checkUserDenyRules('docker system prune -af').denied).toBe(true);
    expect(validateCommand('docker system prune -af').valid).toBe(false);
  });

  it('checkUserDenyRules bloque la sous-commande interdite d’une chaîne', () => {
    const verdicts = CHAINED.map((command) => ({
      command,
      denied: checkUserDenyRules(command).denied,
    }));
    expect(verdicts).toEqual(CHAINED.map((command) => ({ command, denied: true })));
  });

  it('validateCommand (le point de passage des deux chemins bash) refuse la chaîne', () => {
    const verdicts = CHAINED.map((command) => ({
      command,
      valid: validateCommand(command).valid,
    }));
    expect(verdicts).toEqual(CHAINED.map((command) => ({ command, valid: false })));
  });
});
