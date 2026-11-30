/**
 * Chasse aux bugs 2026-11-09 — zone commandes-m-z.
 *
 * Affirmé : `buddy pairing add <id> -c <canal>` (src/commands/pairing.ts l.118-128)
 * appelle `approveDirectly()` sur un `DMPairingManager` neuf sans charger
 * l'allowlist du disque. `persistAllowlist()` (src/channels/dm-pairing.ts
 * l.564-589) réécrit alors chaque `*-allowFrom.json` existant avec le seul état
 * en mémoire : le fichier du canal visé ne garde que le nouvel expéditeur et
 * ceux des autres canaux deviennent `[]`.
 *
 * Ce test affirme le comportement CORRECT : après `pairing add C -c telegram`,
 * telegram garde A et gagne C, discord garde B.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedHome, type IsolatedHome } from '../helpers/isolated-home.js';
import { resetDMPairing } from '../../src/channels/dm-pairing.js';
import { createPairingCommand } from '../../src/commands/pairing.js';

interface StoredSender {
  senderId: string;
  channelType: string;
}

async function readSenders(file: string): Promise<string[]> {
  const raw = JSON.parse(await fs.readFile(file, 'utf8')) as StoredSender[];
  return raw.map((s) => s.senderId).sort();
}

describe('buddy pairing add — préserve l\'allowlist déjà persistée', () => {
  let home: IsolatedHome;
  let credentialsDir: string;

  beforeEach(async () => {
    home = createIsolatedHome('chasse-pairing-add-');
    const dir = home.enter();
    resetDMPairing();
    credentialsDir = path.join(dir, '.codebuddy', 'credentials');
    await fs.mkdir(credentialsDir, { recursive: true });
    const approvedAt = new Date('2026-11-01T10:00:00.000Z').toISOString();
    await fs.writeFile(
      path.join(credentialsDir, 'telegram-allowFrom.json'),
      JSON.stringify([{ channelType: 'telegram', senderId: 'A', approvedAt, approvedBy: 'owner' }])
    );
    await fs.writeFile(
      path.join(credentialsDir, 'discord-allowFrom.json'),
      JSON.stringify([{ channelType: 'discord', senderId: 'B', approvedAt, approvedBy: 'owner' }])
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDMPairing();
    home.leave();
  });

  it('ajoute C sur telegram sans perdre A (telegram) ni B (discord)', async () => {
    const cmd = createPairingCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['add', 'C', '-c', 'telegram'], { from: 'user' });

    const telegram = await readSenders(path.join(credentialsDir, 'telegram-allowFrom.json'));
    const discord = await readSenders(path.join(credentialsDir, 'discord-allowFrom.json'));

    expect({ telegram, discord }).toEqual({ telegram: ['A', 'C'], discord: ['B'] });
  });
});
