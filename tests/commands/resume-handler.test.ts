import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  describeResumeOutcome,
  formatResumeDate,
  formatResumeList,
  formatResumeRow,
  handleResumeText,
  listResumableSessions,
  resumeIntoChat,
  resumeSessionIntoAgent,
  sessionTitle,
  shortSessionId,
  type ResumeAgent,
} from '../../src/commands/handlers/resume-handler.js';
import { parseSessionCommandsConfig } from '../../src/config/session-commands.js';
import type { ChatEntry } from '../../src/agent/types.js';
import type { Session, SessionStore } from '../../src/persistence/session-store.js';

const project = path.resolve('/tmp/projet-reprise');
const other = path.resolve('/tmp/autre-projet');

function session(id: string, overrides: Partial<Session> = {}): Session {
  const at = overrides.lastAccessedAt ?? new Date(2026, 10, 22, 9, 5);
  return {
    id,
    name: `Session ${id}`,
    workingDirectory: project,
    model: 'qwen3:4b',
    messages: [
      { type: 'user', content: `Premier message de ${id}`, timestamp: at.toISOString() },
      { type: 'assistant', content: 'Réponse.', timestamp: at.toISOString() },
    ],
    createdAt: at,
    lastAccessedAt: at,
    ...overrides,
  };
}

const config = parseSessionCommandsConfig({}).resume;

describe('listResumableSessions', () => {
  it('garde les sessions du projet, les plus récentes d’abord, sans la session courante ni les vides', () => {
    const rows = listResumableSessions([
      session('ancienne', { lastAccessedAt: new Date(2026, 10, 20) }),
      session('recente', { lastAccessedAt: new Date(2026, 10, 22) }),
      session('courante', { lastAccessedAt: new Date(2026, 10, 23) }),
      session('ailleurs', { workingDirectory: other }),
      session('vide', { messages: [] }),
    ], { cwd: project, excludeId: 'courante', config });

    expect(rows.map((r) => r.id)).toEqual(['recente', 'ancienne']);
    expect(rows[0]).toMatchObject({ turns: 1, messageCount: 2, title: 'Premier message de recente' });
  });

  it('respecte pickerLimit et projectOnly de la configuration', () => {
    const many = Array.from({ length: 15 }, (_, i) => session(`s${i}`, { lastAccessedAt: new Date(2026, 10, 1 + i) }));
    expect(listResumableSessions(many, { cwd: project, config })).toHaveLength(config.pickerLimit);

    const limited = parseSessionCommandsConfig({ resume: { pickerLimit: 3, projectOnly: false } }).resume;
    const rows = listResumableSessions([...many, session('ailleurs', { workingDirectory: other, lastAccessedAt: new Date(2027, 0, 1) })], { cwd: project, config: limited });
    expect(rows.map((r) => r.id)).toEqual(['ailleurs', 's14', 's13']);
  });

  it('compte les tours comme les messages utilisateur', () => {
    const s = session('tours', {
      messages: [
        { type: 'user', content: 'un', timestamp: '' },
        { type: 'tool_call', content: '', timestamp: '' },
        { type: 'tool_result', content: 'ok', timestamp: '' },
        { type: 'assistant', content: 'fait', timestamp: '' },
        { type: 'user', content: 'deux', timestamp: '' },
      ],
    });
    expect(listResumableSessions([s], { cwd: project, config })[0]?.turns).toBe(2);
  });
});

describe('sessionTitle et formatResumeRow', () => {
  it('prend le nom choisi, sinon le premier message, tronqué à titleMaxChars', () => {
    expect(sessionTitle(session('a', { name: 'Refonte du parseur' }), config)).toBe('Refonte du parseur');
    expect(sessionTitle(session('a'), config)).toBe('Premier message de a');
    const long = 'x'.repeat(200);
    const title = sessionTitle(session('a', { messages: [{ type: 'user', content: long, timestamp: '' }] }), config);
    expect([...title]).toHaveLength(config.titleMaxChars);
    expect(title.endsWith('…')).toBe(true);
  });

  it('tient dans la largeur, et montre l’id court à partir de 60 colonnes', () => {
    const row = listResumableSessions([session('abcdef1234567890', {
      messages: [{ type: 'user', content: 'Un titre très long qui ne tiendra jamais sur une ligne de quatre-vingts colonnes du tout', timestamp: '' }],
    })], { cwd: project, config })[0]!;
    for (const width of [40, 80, 160]) {
      const line = formatResumeRow(row, width);
      expect([...line].length).toBeLessThanOrEqual(width);
      expect(line.startsWith(formatResumeDate(row.lastAccessedAt))).toBe(true);
      expect(line).toContain('1 tour');
    }
    expect(formatResumeRow(row, 80)).toContain('abcdef12');
    expect(formatResumeRow(row, 40)).not.toContain('abcdef12');
    expect(formatResumeRow(row, 160)).toContain(row.title);
    expect(formatResumeRow(row, 80)).not.toContain(row.title);
  });

  it('aligne tours et id d’une ligne à l’autre, quels que soient les titres', () => {
    const rows = listResumableSessions([
      session('session_aaaa1111_x', { name: 'Court', lastAccessedAt: new Date(2026, 10, 22) }),
      session('session_bbbb2222_y', { name: 'Un titre nettement plus long que le premier', lastAccessedAt: new Date(2026, 10, 21) }),
    ], { cwd: project, config });
    for (const width of [80, 160]) {
      const [a, b] = rows.map((r) => formatResumeRow(r, width));
      expect([...a!].length).toBe([...b!].length);
      expect(a!.indexOf('1 tour')).toBe(b!.indexOf('1 tour'));
    }
  });

  it('formate la date sans dépendre de la locale', () => {
    expect(formatResumeDate(new Date(2026, 0, 3, 7, 4))).toBe('2026-01-03 07:04');
  });
});

function fakeAgent(sessions: Session[], currentId: string | null = null) {
  const store = {
    listSessions: vi.fn(() => sessions),
    getCurrentSessionId: vi.fn(() => currentId),
    resumeSession: vi.fn(async (id: string) => sessions.find((s) => s.id === id) ?? null),
  };
  const history: ChatEntry[] = [{ type: 'user', content: 'repris', timestamp: new Date() }];
  const agent = {
    getSessionStore: () => store as unknown as SessionStore,
    hydratePersistedSession: vi.fn(),
    getChatHistory: vi.fn(() => history),
    persistInteractiveSession: vi.fn(async () => {}),
  };
  return { agent: agent as ResumeAgent & typeof agent, store, history };
}

describe('id court des vrais ids du magasin (session_<horodatage>_<aléa>)', () => {
  it('retire le préfixe commun pour que deux sessions aient des ids courts distincts', () => {
    expect(shortSessionId('session_mwrfc3o5_oerd4w', config)).toBe('mwrfc3o5');
    expect(shortSessionId('session_mwrfcts2_655yni', config)).toBe('mwrfcts2');
    expect(shortSessionId('abcdef1234567890', config)).toBe('abcdef12');
    expect(shortSessionId('session_', config)).toBe('session_');
    const custom = parseSessionCommandsConfig({ resume: { shortIdChars: 4, idPrefixes: ['run-'] } }).resume;
    expect(shortSessionId('run-xyz98765', custom)).toBe('xyz9');
  });

  it('l’id court affiché par le sélecteur reprend la bonne session', async () => {
    const a = session('session_mwrfc3o5_oerd4w');
    const b = session('session_mwrfcts2_655yni');
    const rows = listResumableSessions([a, b], { cwd: project, config });
    expect(rows.map((r) => formatResumeRow(r, 80))).toEqual([
      expect.stringContaining('mwrfc3o5'),
      expect.stringContaining('mwrfcts2'),
    ]);
    const { agent, store } = fakeAgent([a, b]);
    const outcome = await resumeSessionIntoAgent(agent, rows[1]!.shortId);
    expect(store.resumeSession).toHaveBeenCalledWith('session_mwrfcts2_655yni');
    expect(describeResumeOutcome(outcome, rows[1]!.shortId)).toContain('(mwrfcts2)');
  });
});

describe('resumeSessionIntoAgent', () => {
  it('reprend par préfixe : sauvegarde d’abord la conversation courante, puis hydrate', async () => {
    const target = session('abc12345-0000');
    const { agent, store } = fakeAgent([target, session('zzz')], 'zzz');
    const outcome = await resumeSessionIntoAgent(agent, 'abc1');
    expect(outcome.kind).toBe('resumed');
    expect(agent.persistInteractiveSession).toHaveBeenCalledBefore(store.resumeSession);
    expect(store.resumeSession).toHaveBeenCalledWith('abc12345-0000');
    expect(agent.hydratePersistedSession).toHaveBeenCalledWith(target);
  });

  it('signale la session courante, un préfixe ambigu et un id inconnu sans hydrater', async () => {
    const { agent } = fakeAgent([session('abc1-x'), session('abc1-y')], 'abc1-x');
    expect((await resumeSessionIntoAgent(agent, 'abc1-x')).kind).toBe('current');
    const ambiguous = await resumeSessionIntoAgent(agent, 'abc1');
    expect(ambiguous.kind).toBe('ambiguous');
    expect(describeResumeOutcome(ambiguous, 'abc1')).toContain('2 sessions');
    const none = await resumeSessionIntoAgent(agent, 'inconnu');
    expect(describeResumeOutcome(none, 'inconnu')).toContain('Session introuvable : « inconnu »');
    expect(agent.hydratePersistedSession).not.toHaveBeenCalled();
  });

  it('borne la liste d’un préfixe ambigu par pickerLimit de la configuration', () => {
    const matches = Array.from({ length: 7 }, (_, i) => session(`abc1-${i}`));
    const limited = parseSessionCommandsConfig({ resume: { pickerLimit: 3 } }).resume;
    const text = describeResumeOutcome({ kind: 'ambiguous', matches }, 'abc1', limited);
    expect(text).toContain('7 sessions');
    expect(text.split('\n').filter((l) => l.startsWith('  abc1-'))).toHaveLength(3);
  });
});

describe('resumeIntoChat', () => {
  it('remplace l’historique affiché par la session reprise, suivie de l’avis', async () => {
    const { agent } = fakeAgent([session('abc12345')]);
    let shown: ChatEntry[] = [{ type: 'user', content: 'ancienne vue', timestamp: new Date() }];
    await resumeIntoChat(agent, 'abc12345', (update) => { shown = update(shown); });
    expect(shown.map((e) => e.content)).toEqual(['repris', expect.stringContaining('📂 Session reprise')]);
  });

  it('ajoute un message d’erreur sans toucher à la vue quand la reprise échoue', async () => {
    const { agent, store } = fakeAgent([session('abc12345')]);
    store.resumeSession.mockRejectedValueOnce(new Error('disque plein'));
    let shown: ChatEntry[] = [{ type: 'user', content: 'vue', timestamp: new Date() }];
    await resumeIntoChat(agent, 'abc12345', (update) => { shown = update(shown); });
    expect(shown.map((e) => e.content)).toEqual(['vue', '❌ Reprise impossible : disque plein']);
  });
});

describe('repli textuel', () => {
  it('liste les sessions, ou dit qu’il n’y en a aucune', async () => {
    expect(formatResumeList([])).toBe('Aucune session à reprendre pour ce projet.');
    const store = { listSessions: () => [session('abc12345')], getCurrentSessionId: () => null };
    const result = await handleResumeText([], store, project);
    expect(result.entry?.content).toContain('Sessions récentes de ce projet (1)');
    expect(result.entry?.content).toContain('abc12345');
    const withId = await handleResumeText(['abc1'], store, project);
    expect(withId.entry?.content).toContain('buddy --resume abc1');
  });
});
