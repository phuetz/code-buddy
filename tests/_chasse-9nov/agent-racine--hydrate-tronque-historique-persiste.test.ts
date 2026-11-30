/**
 * Chasse aux bogues 2026-11-09, zone agent-racine.
 *
 * Défaut affirmé : la reprise (`hydratePersistedSession` → `setChatHistory`)
 * fait tourner `trimHistory()`, qui tronque SUR PLACE les anciennes entrées
 * (contenu à 500 caractères, sortie d'outil à 200) et ne garde que les 1000
 * dernières ; la sauvegarde suivante (`saveCurrentSession` →
 * `updateCurrentSession`) réécrit alors la session sur disque avec ces textes
 * coupés.
 *
 * Ce test affirme le comportement CORRECT : reprise puis sauvegarde rendent
 * l'historique enregistré à l'identique.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionStore } from '../../src/persistence/session-store.js';
import { SessionFacade } from '../../src/agent/facades/session-facade.js';
import { MessageHistoryManager } from '../../src/agent/facades/message-history-manager.js';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import type { ChatEntry } from '../../src/agent/types.js';
import type { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { removeTestDir } from '../helpers/tmp.js';

let directory: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  if (directory) removeTestDir(directory);
  directory = undefined;
});

function buildHistory(count: number): ChatEntry[] {
  const entries: ChatEntry[] = [];
  for (let i = 0; i < count; i++) {
    const marker = `#${String(i).padStart(4, '0')} `;
    if (i % 2 === 0) {
      entries.push({ type: 'user', content: marker + 'u'.repeat(1000), timestamp: new Date(1_700_000_000_000 + i) });
    } else {
      entries.push({
        type: 'tool_result',
        content: marker + 't'.repeat(1000),
        timestamp: new Date(1_700_000_000_000 + i),
        toolResult: { success: true, output: marker + 'o'.repeat(1000) },
      });
    }
  }
  return entries;
}

async function resumeThenSave(count: number) {
  directory = mkdtempSync(join(tmpdir(), 'cb-hydrate-trim-'));
  vi.stubEnv('CODEBUDDY_SESSIONS_DIR', directory);
  vi.stubEnv('SESSION_ENCRYPTION', 'false');
  const store = new SessionStore({ useSQLite: false, encryptionKeyPath: join(directory, 'key') });
  const session = await store.createSession('reprise', 'grok-code-fast-1');
  const facade = new SessionFacade({ sessionStore: store, checkpointManager: {} as CheckpointManager });

  const original = buildHistory(count);
  await facade.saveCurrentSession(original);
  const saved = await store.loadSession(session.id);
  expect(saved?.messages).toHaveLength(count);

  // Même configuration que BaseAgent (MAX_HISTORY_SIZE = MAX_MESSAGES_SIZE = 1000).
  const historyManager = new MessageHistoryManager({ maxHistorySize: 1000, maxMessagesSize: 1000 });
  CodeBuddyAgent.prototype.hydratePersistedSession.call({
    sessionStore: store,
    codebuddyClient: { isAnthropicNative: () => false },
    getCurrentModel: () => 'grok-code-fast-1',
    historyManager,
    get messages() { return historyManager.getMessages(); },
    setWorkingDirectory: vi.fn(),
  } as unknown as CodeBuddyAgent, saved!);

  const resumedView = historyManager.getChatHistory();
  // Sauvegarde suivante, comme CodeBuddyAgent.saveCurrentSession après un tour.
  await facade.saveCurrentSession(historyManager.getChatHistory());
  const reloaded = await store.loadSession(session.id);
  return { original, resumedView, reloaded };
}

describe('Reprise de session : historique intact jusque sur disque', () => {
  it('ne tronque ni le contenu ni la sortie d\'outil des anciennes entrées reprises puis resauvegardées', async () => {
    const { original, resumedView, reloaded } = await resumeThenSave(150);
    const firstLength = original[0]!.content.length; // 1006
    const firstOutputLength = original[1]!.toolResult!.output!.length; // 1006

    // Fichier de session après la sauvegarde suivante (l'affirmation principale)
    expect(reloaded?.messages).toHaveLength(150);
    expect(reloaded?.messages[0]?.content.length, 'contenu de la 1re entrée sur disque').toBe(firstLength);
    expect(reloaded?.messages[1]?.toolResult?.output?.length, 'sortie d\'outil de la 2e entrée sur disque').toBe(firstOutputLength);
    expect(reloaded?.messages[0]?.content).toBe(original[0]?.content);

    // Vue reprise (interface + historique de l'agent)
    expect(resumedView[0]?.content.length, 'contenu de la 1re entrée reprise').toBe(firstLength);
    expect(resumedView[1]?.toolResult?.output?.length, 'sortie d\'outil reprise').toBe(firstOutputLength);
  });

  it('ne supprime pas les entrées au-delà de 1000 lors de la reprise puis de la sauvegarde', async () => {
    const { original, reloaded } = await resumeThenSave(1100);

    expect(reloaded?.messages).toHaveLength(1100);
    expect(reloaded?.messages[0]?.content).toBe(original[0]?.content);
  });
});
