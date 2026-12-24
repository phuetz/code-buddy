/**
 * Cowork 2.4, étape E8 — contrat IPC de « Annuler ce tour » et CÂBLAGE de bout en bout.
 *
 * Avant E8, `checkpoint.undo/redo/list/restore` ne prenaient aucun identifiant, n'étaient atteints que
 * si `CODEBUDDY_ENGINE_PATH` était posé, et interrogeaient le gestionnaire de `process.cwd()` d'Electron,
 * jamais celui du dossier de la session où le runner enregistrait les tours.
 *
 * Ici : les vrais handlers (`registerCheckpointIpcHandlers`), le vrai runner (`CodeBuddyEngineRunner`,
 * dont l'adaptateur factice écrit de vrais fichiers pendant le tour), et le vrai moteur de snapshots
 * chargé par le même `loadCoreModule` pour le producteur et pour l'IPC. Seuls l'adaptateur LLM et les
 * ponts persona/raisonnement sont doublés.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, ServerEvent, Session } from '../src/renderer/types';
import { gitNullDevice } from '../../src/utils/git-safety';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  engineAvailable: true,
}));

vi.mock('electron', () => {
  const app = { isPackaged: false, isReady: () => true, getPath: () => '/tmp', getVersion: () => '0.0.0' };
  const ipcMain = {
    on: vi.fn(),
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => h.handlers.set(channel, fn),
  };
  const electron = { app, ipcMain, shell: { openPath: vi.fn() } };
  return { default: electron, ...electron };
});

// Producteur ET IPC passent par ce chargeur : le même module, donc les mêmes gestionnaires.
vi.mock('../src/main/utils/core-loader', () => ({
  loadCoreModule: vi.fn(async (relativePath: string) => {
    if (relativePath !== 'checkpoints/ghost-snapshot.js' || !h.engineAvailable) return null;
    return import('../../src/checkpoints/ghost-snapshot');
  }),
}));
vi.mock('../src/main/identity/identity-bridge', () => ({
  getIdentityBridge: () => ({ ensureLoaded: async () => [], getActive: () => null, getDetail: async () => null }),
}));
vi.mock('../src/main/reasoning/reasoning-bridge', () => ({ getReasoningBridge: () => ({}) }));
vi.mock('../src/main/reasoning/reasoning-capture', () => ({
  createReasoningCapture: () => ({ push: vi.fn(), complete: vi.fn() }),
}));

import { registerCheckpointIpcHandlers } from '../src/main/ipc/checkpoint-ipc';
import { CodeBuddyEngineRunner } from '../src/main/engine/codebuddy-engine-runner';
import { resetGhostSnapshotManager } from '../../src/checkpoints/ghost-snapshot';

const roots: string[] = [];
const sessions = new Map<string, Session>();

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}
function repo(name: string, files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `e8-ipc-${name}-`)));
  roots.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'e8@example.invalid');
  git(dir, 'config', 'user.name', 'E8');
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
function write(dir: string, file: string, content: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true });
  writeFileSync(join(dir, file), content);
}
function hashes(dir: string, files: string[]): Record<string, string> {
  return Object.fromEntries(
    files.map((f) => {
      const p = join(dir, f);
      return [f, existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'ABSENT'];
    }),
  );
}
function session(id: string, cwd: string | undefined): Session {
  const s = {
    id,
    title: id,
    status: 'idle',
    cwd,
    mountedPaths: [],
    allowedTools: [],
    memoryEnabled: false,
    createdAt: 0,
    updatedAt: 0,
  } as unknown as Session;
  sessions.set(id, s);
  return s;
}
const invoke = (channel: string, ...args: unknown[]) => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`handler absent : ${channel}`);
  return handler({}, ...args) as Promise<Record<string, unknown>>;
};

/** Runner réel ; chaque tour applique `writes[session]` pendant l'exécution, comme un outil d'écriture. */
function makeRunner(events: ServerEvent[], writes: Map<string, () => void>) {
  const adapter = {
    runSession: vi.fn(async (sessionId: string, _m: unknown, onEvent: (event: { type: string }) => void) => {
      writes.get(sessionId)?.();
      onEvent({ type: 'done' });
      return { content: '' };
    }),
    cancel: vi.fn(),
    clearSession: vi.fn(),
  };
  return new CodeBuddyEngineRunner(adapter as never, {
    sendToRenderer: (event: ServerEvent) => events.push(event),
    saveMessage: (_message: Message) => undefined,
  });
}

beforeEach(() => {
  h.handlers.clear();
  h.engineAvailable = true;
  sessions.clear();
  resetGhostSnapshotManager();
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitNullDevice());
  registerCheckpointIpcHandlers({ getSession: (id) => sessions.get(id) ?? null });
});
afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('comparaison A/B après édition acceptée et édition refusée', () => {
  it('compare les deux états réels ; les fichiers ignorés restent hors des snapshots', async () => {
    const root = repo('comparaison', { 'note.txt': 'Bonjour initial\n', '.gitignore': 'ignore/\n' });
    write(root, 'ignore/note.txt', 'Initial ignoré\n');
    const s = session('comparaison', root);
    const events: ServerEvent[] = [];
    const writes = new Map<string, () => void>([['comparaison', () => {
      write(root, 'note.txt', 'Bonjour accepté\n');
      write(root, 'ignore/note.txt', 'Modifié ignoré\n');
    }]]);
    const runner = makeRunner(events, writes);
    await runner.run(s, 'édition autorisée', []);
    writes.set('comparaison', () => {}); // Un refus termine le tour sans écriture.
    await runner.run(s, 'édition refusée', []);
    const list = await invoke('checkpoint.list', s.id) as unknown as {
      timeline: { turns: Array<{ beforeCommit: string; afterCommit: string }> };
    };
    const [first, second] = list.timeline.turns;
    const handler = h.handlers.get('checkpoint.compare')!;
    const diffs = await handler({}, root, first!.beforeCommit, second!.beforeCommit);
    expect(diffs).toEqual([expect.objectContaining({
      path: 'note.txt', action: 'modify', linesAdded: 1, linesRemoved: 1,
      excerpt: expect.stringContaining('-Bonjour initial\n+Bonjour accepté'),
    })]);
    expect(await handler({}, root, second!.beforeCommit, second!.afterCommit)).toEqual([]);
    expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('Bonjour accepté\n');
    // Le témoin de l'ancienne recette était ignoré : Git ne peut pas en produire le diff.
    expect(git(root, 'show', `${second!.beforeCommit}:.gitignore`)).toBe('ignore/\n');
    expect(() => git(root, 'show', `${second!.beforeCommit}:ignore/note.txt`)).toThrow();
  });
});

describe('E8 — contrat IPC : un identifiant de session exact, sinon une erreur explicite', () => {
  it.each(['checkpoint.undo', 'checkpoint.redo'])('%s sans identifiant, vide ou non textuel : invalid-session', async (channel) => {
    for (const bad of [undefined, '', '   ', 42, null, { id: 'x' }]) {
      expect(await invoke(channel, bad)).toMatchObject({ ok: false, reason: 'invalid-session' });
    }
  });

  it('list sans identifiant : invalid-session, jamais une chronologie globale', async () => {
    expect(await invoke('checkpoint.list')).toEqual({ ok: false, reason: 'invalid-session' });
  });

  it('session inconnue, session sans dossier, moteur absent : erreurs distinctes', async () => {
    session('sans-dossier', undefined);
    session('ok', repo('ok', { 'a.txt': '0\n' }));
    expect(await invoke('checkpoint.undo', 'inconnue')).toMatchObject({ ok: false, reason: 'unknown-session' });
    expect(await invoke('checkpoint.undo', 'sans-dossier')).toMatchObject({ ok: false, reason: 'no-workspace' });
    h.engineAvailable = false;
    expect(await invoke('checkpoint.undo', 'ok')).toMatchObject({ ok: false, reason: 'engine-unavailable' });
    expect(await invoke('checkpoint.list', 'ok')).toMatchObject({ ok: false, reason: 'engine-unavailable' });
  });

  it('session connue sans tour : rien à annuler (pas de repli sur une autre chronologie)', async () => {
    session('neuve', repo('neuve', { 'a.txt': '0\n' }));
    expect(await invoke('checkpoint.undo', 'neuve')).toMatchObject({ ok: false, reason: 'nothing-to-undo' });
    expect(await invoke('checkpoint.list', 'neuve')).toMatchObject({
      ok: true,
      timeline: { sessionId: 'neuve', turns: [], canUndo: false },
    });
  });

  it('restore exige aussi la session ; un tour inexistant est refusé', async () => {
    session('neuve', repo('neuve', { 'a.txt': '0\n' }));
    expect(await invoke('checkpoint.restore', undefined, 't')).toMatchObject({ ok: false, reason: 'invalid-session' });
    expect(await invoke('checkpoint.restore', 'neuve', '')).toMatchObject({ ok: false, reason: 'invalid-turn' });
    expect(await invoke('checkpoint.restore', 'neuve', 'inexistant')).toMatchObject({ ok: false });
  });
});

describe('E8 — câblage : runner réel → moteur réel → IPC, tours A/B intercalés', () => {
  const FILES = ['app.txt', 'src/neuf.txt'];

  it('undo(B) puis redo(B) par l’IPC : seuls les fichiers de B changent, A reste identique', { timeout: process.platform === 'win32' ? 12_000 : undefined }, async () => {
    const rootA = repo('A', { 'app.txt': 'A v0\n' });
    const rootB = repo('B', { 'app.txt': 'B v0\n' });
    const sA = session('session-A', rootA);
    const sB = session('session-B', rootB);
    const events: ServerEvent[] = [];
    const writes = new Map<string, () => void>();
    const runner = makeRunner(events, writes);

    writes.set('session-A', () => write(rootA, 'app.txt', 'A v1\n'));
    await runner.run(sA, 'tour A1', []);
    const beforeB = hashes(rootB, FILES);
    writes.set('session-B', () => {
      write(rootB, 'app.txt', 'B v1\n');
      write(rootB, 'src/neuf.txt', 'créé par B\n');
    });
    await runner.run(sB, 'tour B1', []);
    const afterB = hashes(rootB, FILES);
    writes.set('session-A', () => write(rootA, 'app.txt', 'A v2\n'));
    await runner.run(sA, 'tour A2', []);
    const stateA = hashes(rootA, FILES);

    // Le producteur a ouvert puis clos chaque tour, avec sa session.
    const lifecycle = events
      .filter((e) => e.type === 'checkpoint.created' || e.type === 'checkpoint.completed')
      .map((e) => `${e.type}:${(e.payload as { sessionId: string }).sessionId}`);
    expect(lifecycle).toEqual([
      'checkpoint.created:session-A', 'checkpoint.completed:session-A',
      'checkpoint.created:session-B', 'checkpoint.completed:session-B',
      'checkpoint.created:session-A', 'checkpoint.completed:session-A',
    ]);

    const listA = JSON.stringify(await invoke('checkpoint.list', 'session-A'));
    expect(await invoke('checkpoint.list', 'session-B')).toMatchObject({
      ok: true,
      timeline: { sessionId: 'session-B', workspace: rootB, canUndo: true, undoTarget: { turn: 1, files: ['app.txt', 'src/neuf.txt'] } },
    });

    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: true, op: 'undo', turn: { sessionId: 'session-B' } });
    expect(hashes(rootB, FILES)).toEqual(beforeB);
    expect(hashes(rootA, FILES)).toEqual(stateA);
    expect(JSON.stringify(await invoke('checkpoint.list', 'session-A'))).toBe(listA);

    expect(await invoke('checkpoint.redo', 'session-B')).toMatchObject({ ok: true, op: 'redo' });
    expect(hashes(rootB, FILES)).toEqual(afterB);
    expect(hashes(rootA, FILES)).toEqual(stateA);
    expect(JSON.stringify(await invoke('checkpoint.list', 'session-A'))).toBe(listA);

    // A est annulable par son propre identifiant : son dernier tour, et lui seul.
    expect(await invoke('checkpoint.undo', 'session-A')).toMatchObject({ ok: true, turn: { turn: 2 } });
    expect(readFileSync(join(rootA, 'app.txt'), 'utf8')).toBe('A v1\n');
    expect(hashes(rootB, FILES)).toEqual(afterB);
  });

  it('restore(B, tour 1) revient avant le premier tour de B par annulations successives', async () => {
    const rootB = repo('B', { 'app.txt': 'B v0\n' });
    const sB = session('session-B', rootB);
    const events: ServerEvent[] = [];
    const writes = new Map<string, () => void>();
    const runner = makeRunner(events, writes);
    writes.set('session-B', () => write(rootB, 'app.txt', 'B v1\n'));
    await runner.run(sB, 'B1', []);
    writes.set('session-B', () => write(rootB, 'app.txt', 'B v2\n'));
    await runner.run(sB, 'B2', []);
    const list = (await invoke('checkpoint.list', 'session-B')) as { timeline: { turns: Array<{ id: string }> } };
    const result = await invoke('checkpoint.restore', 'session-B', list.timeline.turns[0]!.id);
    expect(result).toMatchObject({ ok: true });
    expect((result.undone as unknown[]).length).toBe(2);
    expect(readFileSync(join(rootB, 'app.txt'), 'utf8')).toBe('B v0\n');
  });
});

/**
 * Reprise 1 (revue Codex du 14/10) : par le VRAI runner et la VRAIE IPC, deux sessions dont les
 * dossiers sont le même dossier physique écrit autrement (barre finale, lien symbolique) ou imbriqués
 * (racine et sous-dossier). Les tours se chevauchent réellement : le tour de A attend pendant que B
 * travaille. Annuler B doit refuser sans rien toucher ; en tours successifs, ne retirer que B.
 */
function gatedRunner(events: ServerEvent[], writes: Map<string, () => void>, gates: Map<string, Promise<void>>) {
  const adapter = {
    runSession: vi.fn(async (sessionId: string, _m: unknown, onEvent: (event: { type: string }) => void) => {
      await gates.get(sessionId);
      writes.get(sessionId)?.();
      onEvent({ type: 'done' });
      return { content: '' };
    }),
    cancel: vi.fn(),
    clearSession: vi.fn(),
  };
  return new CodeBuddyEngineRunner(adapter as never, {
    sendToRenderer: (event: ServerEvent) => events.push(event),
    saveMessage: (_message: Message) => undefined,
  });
}

/** A démarre et attend ; B fait tout son tour ; A termine. */
async function overlappingRuns(cwdA: string, cwdB: string, write_: { a: () => void; b: () => void }) {
  const sA = session('session-A', cwdA);
  const sB = session('session-B', cwdB);
  const events: ServerEvent[] = [];
  const writes = new Map<string, () => void>([['session-A', write_.a], ['session-B', write_.b]]);
  let release!: () => void;
  const gates = new Map<string, Promise<void>>([['session-A', new Promise<void>((r) => { release = r; })]]);
  const runner = gatedRunner(events, writes, gates);
  const runA = runner.run(sA, 'tour A', []);
  await vi.waitFor(() => expect(events.some((e) => e.type === 'checkpoint.created' && (e.payload as { sessionId: string }).sessionId === 'session-A')).toBe(true));
  await runner.run(sB, 'tour B', []);
  release();
  await runA;
  return events;
}

describe('E8 reprise 1 — runner + IPC : chemins équivalents ou imbriqués', () => {
  it.each([
    ['barre finale', (root: string) => `${root}/`],
    ['lien symbolique', (root: string) => {
      const link = join(realpathSync(tmpdir()), `e8-ipc-lien-${process.pid}-${Date.now()}`);
      symlinkSync(root, link);
      roots.push(link);
      return link;
    }],
  ])('même dossier écrit autrement (%s) : undo(B) refuse, a.txt et b.txt intacts', async (_name, alias) => {
    const root = repo('alias', { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    await overlappingRuns(root, alias(root), {
      a: () => write(root, 'a.txt', 'écrit par A\n'),
      b: () => write(root, 'b.txt', 'écrit par B\n'),
    });
    const before = hashes(root, ['a.txt', 'b.txt']);
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['a.txt', 'b.txt'])).toEqual(before);
    expect(await invoke('checkpoint.list', 'session-B')).toMatchObject({ ok: true, timeline: { canUndo: false } });
  });

  it('racine (A) et sous-dossier (B), tours chevauchés : undo(B) et undo(A) refusent, rien ne bouge', async () => {
    const root = repo('imbrique', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    await overlappingRuns(root, join(root, 'sub'), {
      a: () => write(root, 'sub/a.txt', 'écrit par A\n'),
      b: () => write(root, 'sub/b.txt', 'écrit par B\n'),
    });
    const before = hashes(root, ['sub/a.txt', 'sub/b.txt']);
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await invoke('checkpoint.undo', 'session-A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['sub/a.txt', 'sub/b.txt'])).toEqual(before);
  });

  it('racine puis sous-dossier, tours successifs : undo(B) ne retire que le fichier de B', async () => {
    const root = repo('successifs', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    const sA = session('session-A', root);
    const sB = session('session-B', join(root, 'sub'));
    const events: ServerEvent[] = [];
    const writes = new Map<string, () => void>([
      ['session-A', () => write(root, 'sub/a.txt', 'a1\n')],
      ['session-B', () => write(root, 'sub/b.txt', 'b1\n')],
    ]);
    const runner = makeRunner(events, writes);
    await runner.run(sA, 'tour A', []);
    await runner.run(sB, 'tour B', []);
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: true, files: ['b.txt'] });
    expect(readFileSync(join(root, 'sub/a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'sub/b.txt'), 'utf8')).toBe('b0\n');
  });
});

describe('E8 reprise 2 — runner + IPC : dépôt enfant dans un dépôt parent, lien suivi de « .. »', () => {
  it('dépôt git enfant (B) dans un dépôt parent (A), tours chevauchés : undo(B) et undo(A) refusent, rien ne bouge', async () => {
    const parent = repo('imbrique-git', { 'inner/a.txt': 'a0\n', 'inner/b.txt': 'b0\n' });
    const inner = join(parent, 'inner');
    git(inner, 'init', '-q');
    git(inner, 'config', 'user.email', 'e8@example.invalid');
    git(inner, 'config', 'user.name', 'E8');
    git(inner, 'add', '-A');
    git(inner, 'commit', '-q', '-m', 'inner');
    await overlappingRuns(parent, inner, {
      a: () => write(parent, 'inner/a.txt', 'écrit par A\n'),
      b: () => write(parent, 'inner/b.txt', 'écrit par B\n'),
    });
    const before = hashes(parent, ['inner/a.txt', 'inner/b.txt']);
    expect(await invoke('checkpoint.list', 'session-B')).toMatchObject({
      ok: true,
      timeline: { canUndo: false, undoBlockedBy: 'concurrent-turn' },
    });
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await invoke('checkpoint.undo', 'session-A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(parent, ['inner/a.txt', 'inner/b.txt'])).toEqual(before);
  });

  it('dossier de session « lien/.. » : le tour est enregistré dans le dépôt que le système désigne, puis annulé', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'e8-ipc-lien-pp-')));
    roots.push(base);
    // Windows resolves .. lexically before following a junction.
    const real = process.platform === 'win32' ? base : join(base, 'real');
    mkdirSync(join(real, 'sub'), { recursive: true });
    git(real, 'init', '-q');
    git(real, 'config', 'user.email', 'e8@example.invalid');
    git(real, 'config', 'user.name', 'E8');
    write(real, 'f.txt', 'f0\n');
    write(real, 'sub/k.txt', 'k\n');
    git(real, 'add', '-A');
    git(real, 'commit', '-q', '-m', 'real');
    const alias = join(base, 'alias');
    symlinkSync(join(real, 'sub'), alias, process.platform === 'win32' ? 'junction' : 'dir');
    const s = session('session-B', `${alias}/..`);
    const events: ServerEvent[] = [];
    const runner = makeRunner(events, new Map([['session-B', () => write(real, 'f.txt', 'B changed\n')]]));
    await runner.run(s, 'tour B', []);
    expect(events.some((e) => e.type === 'checkpoint.created')).toBe(true);
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(readFileSync(join(real, 'f.txt'), 'utf8')).toBe('f0\n');
  });
});

describe('E8 reprise 3 — runner + IPC : noms qui commencent par « .. »', () => {
  it('dépôt git enfant « ..inner » (B) dans un dépôt parent (A), tours chevauchés : undo(B) et undo(A) refusent', async () => {
    const parent = repo('pp-imbrique', { '..inner/a.txt': 'a0\n', '..inner/b.txt': 'b0\n' });
    const inner = join(parent, '..inner');
    git(inner, 'init', '-q');
    git(inner, 'config', 'user.email', 'e8@example.invalid');
    git(inner, 'config', 'user.name', 'E8');
    git(inner, 'add', '-A');
    git(inner, 'commit', '-q', '-m', 'inner');
    await overlappingRuns(parent, inner, {
      a: () => write(parent, '..inner/a.txt', 'écrit par A\n'),
      b: () => write(parent, '..inner/b.txt', 'écrit par B\n'),
    });
    const before = hashes(parent, ['..inner/a.txt', '..inner/b.txt']);
    expect(await invoke('checkpoint.list', 'session-B')).toMatchObject({
      ok: true,
      timeline: { canUndo: false, undoBlockedBy: 'concurrent-turn' },
    });
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await invoke('checkpoint.undo', 'session-A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(parent, ['..inner/a.txt', '..inner/b.txt'])).toEqual(before);
  });

  it('tour qui crée « ..result.txt » : undo le supprime réellement, redo le recrée', async () => {
    const root = repo('pp-creation', { 'keep.txt': 'k\n' });
    const s = session('session-B', root);
    const events: ServerEvent[] = [];
    const runner = makeRunner(events, new Map([['session-B', () => write(root, '..result.txt', 'créé\n')]]));
    await runner.run(s, 'tour B', []);
    expect(await invoke('checkpoint.undo', 'session-B')).toMatchObject({ ok: true, files: ['..result.txt'] });
    expect(existsSync(join(root, '..result.txt'))).toBe(false);
    expect(await invoke('checkpoint.redo', 'session-B')).toMatchObject({ ok: true, files: ['..result.txt'] });
    expect(readFileSync(join(root, '..result.txt'), 'utf8')).toBe('créé\n');
  });
});

