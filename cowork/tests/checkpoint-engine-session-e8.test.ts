/**
 * Cowork 2.4, étape E8 — « Annuler ce tour » sur le VRAI moteur de snapshots et de vrais dépôts git.
 *
 * Le moteur d'avant (sonde du 14/10 sur ae9731725a) : un seul tour n'était pas annulable, deux tours
 * reculaient de deux tours, un fichier créé n'était jamais supprimé, rétablir perdait le dernier tour,
 * l'index de l'utilisateur restait chargé, et un dépôt sans commit gardait un commit fantôme sur sa
 * branche. Ici chaque geste est mesuré par les empreintes SHA-256 des fichiers.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GhostSnapshotManager,
  canonicalWorkspace,
  getGhostSnapshotManager,
  getSessionGhostSnapshotManager,
  resetGhostSnapshotManager,
} from '../../src/checkpoints/ghost-snapshot';
import { gitNullDevice } from '../../src/utils/git-safety';

const roots: string[] = [];

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
}

/** Dépôt temporaire ; `commit: false` = dépôt sans aucun commit. */
function repo(name: string, files: Record<string, string>, opts: { commit?: boolean } = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `e8-${name}-`)));
  roots.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'e8@example.invalid');
  git(dir, 'config', 'user.name', 'E8');
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  if (opts.commit !== false) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

function write(dir: string, file: string, content: string): void {
  const path = join(dir, file);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

const hash = (dir: string, file: string) => {
  const path = join(dir, file);
  return existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'ABSENT';
};

function hashes(dir: string, files: string[]): Record<string, string> {
  return Object.fromEntries(files.map((f) => [f, hash(dir, f)]));
}

/** Un tour tel que le runner Cowork le produit : snapshot avant, écritures, clôture. */
async function turn(manager: GhostSnapshotManager, sessionId: string, mutate: () => void): Promise<string> {
  const snapshot = await manager.createSnapshot(`Turn: ${sessionId}`, { sessionId });
  expect(snapshot, 'snapshot du tour').not.toBeNull();
  mutate();
  await manager.completeTurn(snapshot!.id);
  return snapshot!.id;
}

beforeEach(() => {
  resetGhostSnapshotManager();
  // Le moteur ne doit pas dépendre d'une identité git configurée chez l'utilisateur.
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitNullDevice());
  vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpdir());
});
afterEach(() => {
  vi.unstubAllEnvs();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('E8 — tours A/B intercalés dans deux dossiers, mêmes noms de fichiers', () => {
  const FILES = ['app.txt', 'src/neuf.txt'];

  it('annuler B puis rétablir B ne touche jamais les fichiers de A', { timeout: process.platform === 'win32' ? 12_000 : undefined }, async () => {
    const rootA = repo('A', { 'app.txt': 'A v0\n' });
    const rootB = repo('B', { 'app.txt': 'B v0\n' });
    const a = getGhostSnapshotManager(rootA);
    const b = getGhostSnapshotManager(rootB);

    await turn(a, 'session-A', () => write(rootA, 'app.txt', 'A v1\n'));
    const beforeB = hashes(rootB, FILES);
    await turn(b, 'session-B', () => {
      write(rootB, 'app.txt', 'B v1\n');
      write(rootB, 'src/neuf.txt', 'créé par B\n');
    });
    const afterB = hashes(rootB, FILES);
    await turn(a, 'session-A', () => {
      write(rootA, 'app.txt', 'A v2\n');
      write(rootA, 'src/neuf.txt', 'créé par A\n');
    });
    const stateA = hashes(rootA, FILES);
    const timelineA = JSON.stringify(a.getSessionTimeline('session-A'));

    const undo = await b.undoSessionTurn('session-B');
    expect(undo).toMatchObject({ ok: true, op: 'undo', turn: { sessionId: 'session-B', turn: 1 } });
    expect(undo.ok && [...undo.files].sort()).toEqual(['app.txt', 'src/neuf.txt']);
    expect(hashes(rootB, FILES)).toEqual(beforeB);
    expect(existsSync(join(rootB, 'src')), 'dossier créé par le tour B retiré').toBe(false);
    expect(hashes(rootA, FILES)).toEqual(stateA);
    expect(JSON.stringify(a.getSessionTimeline('session-A'))).toBe(timelineA);

    const redo = await b.redoSessionTurn('session-B');
    expect(redo).toMatchObject({ ok: true, op: 'redo' });
    expect(hashes(rootB, FILES)).toEqual(afterB);
    expect(hashes(rootA, FILES)).toEqual(stateA);
    expect(JSON.stringify(a.getSessionTimeline('session-A'))).toBe(timelineA);
  });

  it('le gestionnaire d’une session est celui de son dernier tour, jamais celui du processus', async () => {
    const rootA = repo('A', { 'app.txt': 'A v0\n' });
    const rootB = repo('B', { 'app.txt': 'B v0\n' });
    await turn(getGhostSnapshotManager(rootA), 'session-A', () => write(rootA, 'app.txt', 'A v1\n'));
    await turn(getGhostSnapshotManager(rootB), 'session-B', () => write(rootB, 'app.txt', 'B v1\n'));

    expect(getSessionGhostSnapshotManager('session-B', rootA).workspace).toBe(rootB);
    expect(getSessionGhostSnapshotManager('session-A', rootB).workspace).toBe(rootA);
    // Session connue sans tour : le dossier de la session, pas process.cwd().
    expect(getSessionGhostSnapshotManager('session-C', rootB).workspace).toBe(rootB);
    expect(getSessionGhostSnapshotManager('session-C', rootB).workspace).not.toBe(process.cwd());
  });
});

describe('E8 — sémantique d’un tour', () => {
  it('un seul tour est annulable ; le fichier créé disparaît ; rétablir rend l’état d’après le tour', async () => {
    const root = repo('un', { 'app.txt': 'v0\n' });
    const m = getGhostSnapshotManager(root);
    const before = hashes(root, ['app.txt', 'neuf.txt']);
    await turn(m, 's', () => {
      write(root, 'app.txt', 'v1\n');
      write(root, 'neuf.txt', 'créé\n');
    });
    const after = hashes(root, ['app.txt', 'neuf.txt']);

    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: true });
    expect(hashes(root, ['app.txt', 'neuf.txt'])).toEqual(before);
    expect(await m.redoSessionTurn('s')).toMatchObject({ ok: true });
    expect(hashes(root, ['app.txt', 'neuf.txt'])).toEqual(after);
  });

  it('deux tours : annuler recule d’UN tour, puis du précédent ; rétablir dans l’ordre', { timeout: process.platform === 'win32' ? 12_000 : undefined }, async () => {
    const root = repo('deux', { 'app.txt': 'v0\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 's', () => write(root, 'app.txt', 'v1\n'));
    await turn(m, 's', () => write(root, 'app.txt', 'v2\n'));
    const read = () => readFileSync(join(root, 'app.txt'), 'utf8');

    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: true, turn: { turn: 2 } });
    expect(read()).toBe('v1\n');
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: true, turn: { turn: 1 } });
    expect(read()).toBe('v0\n');
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: false, reason: 'nothing-to-undo' });
    expect(await m.redoSessionTurn('s')).toMatchObject({ ok: true, turn: { turn: 1 } });
    expect(read()).toBe('v1\n');
    expect(await m.redoSessionTurn('s')).toMatchObject({ ok: true, turn: { turn: 2 } });
    expect(read()).toBe('v2\n');
    expect(await m.redoSessionTurn('s')).toMatchObject({ ok: false, reason: 'nothing-to-redo' });
  });

  it('réécritures rapides à taille égale (cas « racy git ») : chaque contenu est capturé', { timeout: process.platform === 'win32' ? 30_000 : undefined }, async () => {
    // Index d'origine et écritures dans la même seconde, même taille : sans la date d'origine sur la
    // copie de l'index, git croyait le fichier inchangé et capturait l'ancien contenu.
    for (let i = 0; i < 8; i++) {
      const root = repo(`racy${i}`, { 'sub/x.txt': 'x0\n' });
      const m = getGhostSnapshotManager(join(root, 'sub'));
      await turn(m, 's', () => write(root, 'sub/x.txt', 'x1\n'));
      expect(m.getSessionTimeline('s').turns[0]?.files, `essai ${i}`).toEqual(['x.txt']);
      expect(await m.undoSessionTurn('s'), `essai ${i}`).toMatchObject({ ok: true });
      expect(readFileSync(join(root, 'sub/x.txt'), 'utf8')).toBe('x0\n');
      expect(await m.redoSessionTurn('s'), `essai ${i}`).toMatchObject({ ok: true });
      expect(readFileSync(join(root, 'sub/x.txt'), 'utf8')).toBe('x1\n');
    }
  });

  it('un nouveau tour efface l’historique de rétablissement de sa session', async () => {
    const root = repo('neuf', { 'app.txt': 'v0\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 's', () => write(root, 'app.txt', 'v1\n'));
    await m.undoSessionTurn('s');
    expect(m.getSessionTimeline('s').canRedo).toBe(true);
    await turn(m, 's', () => write(root, 'app.txt', 'autre\n'));
    expect(m.getSessionTimeline('s')).toMatchObject({ canRedo: false, redoTarget: null });
  });

  it('l’index, HEAD et la branche de l’utilisateur ne bougent pas', async () => {
    const root = repo('index', { 'app.txt': 'v0\n', 'garde.txt': 'garde\n' });
    write(root, 'garde.txt', 'modif indexée par l’utilisateur\n');
    git(root, 'add', 'garde.txt');
    const head = git(root, 'rev-parse', 'HEAD');
    const branch = git(root, 'symbolic-ref', 'HEAD');
    const staged = git(root, 'diff', '--cached', '--name-only');
    const m = getGhostSnapshotManager(root);
    await turn(m, 's', () => write(root, 'app.txt', 'v1\n'));
    expect(git(root, 'diff', '--cached', '--name-only')).toBe(staged);
    await m.undoSessionTurn('s');
    await m.redoSessionTurn('s');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(root, 'symbolic-ref', 'HEAD')).toBe(branch);
    expect(git(root, 'diff', '--cached', '--name-only')).toBe(staged);
    expect(git(root, 'log', '--oneline')).not.toContain('[ghost]');
  });

  it('dépôt sans aucun commit : le tour est annulable et la branche reste vide', async () => {
    const root = repo('vide', { 'a.txt': 'x\n' }, { commit: false });
    const m = getGhostSnapshotManager(root);
    await turn(m, 's', () => write(root, 'a.txt', 'y\n'));
    expect(() => git(root, 'rev-parse', '--verify', 'HEAD'), 'aucun commit sur la branche').toThrow();
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: true });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('x\n');
  });

  it('dossier de session dans un sous-dossier : seuls ses fichiers sont restaurés', async () => {
    const top = repo('sous', { 'sub/x.txt': 'x0\n', 'dehors.txt': 'd0\n' });
    const sub = join(top, 'sub');
    const m = getGhostSnapshotManager(sub);
    await turn(m, 's', () => {
      write(sub, 'x.txt', 'x1\n');
      write(top, 'dehors.txt', 'd1\n');
    });
    expect(m.getSessionTimeline('s').turns[0]?.files).toEqual(['x.txt']);
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: true, files: ['x.txt'] });
    expect(readFileSync(join(sub, 'x.txt'), 'utf8')).toBe('x0\n');
    expect(readFileSync(join(top, 'dehors.txt'), 'utf8')).toBe('d1\n');
  });
});

describe('E8 — refus honnêtes, sans aucun effet', () => {
  it('identifiant invalide, session inconnue, tour en cours, dossier hors git', async () => {
    const root = repo('refus', { 'app.txt': 'v0\n' });
    const m = getGhostSnapshotManager(root);
    expect(await m.undoSessionTurn('')).toMatchObject({ ok: false, reason: 'invalid-session' });
    expect(await m.undoSessionTurn(undefined as unknown as string)).toMatchObject({ ok: false, reason: 'invalid-session' });
    expect(await m.redoSessionTurn('   ')).toMatchObject({ ok: false, reason: 'invalid-session' });
    expect(await m.undoSessionTurn('inconnue')).toMatchObject({ ok: false, reason: 'nothing-to-undo' });

    const snap = await m.createSnapshot('en cours', { sessionId: 's' });
    write(root, 'app.txt', 'v1\n');
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: false, reason: 'turn-running' });
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('v1\n');
    await m.completeTurn(snap!.id);

    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'e8-hors-git-')));
    roots.push(plain);
    expect(await getGhostSnapshotManager(plain).undoSessionTurn('s')).toMatchObject({ ok: false, reason: 'not-git' });
  });
});

describe('E8 — deux sessions dans la MÊME racine (comportement documenté)', () => {
  it('tours successifs : annuler A ne retire que les fichiers de A ; B est conservé', async () => {
    const root = repo('meme', { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 'A', () => write(root, 'a.txt', 'a1\n'));
    await turn(m, 'B', () => write(root, 'b.txt', 'b1\n'));
    expect(await m.undoSessionTurn('A')).toMatchObject({ ok: true, files: ['a.txt'] });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a0\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b1\n');
  });

  it('même fichier modifié ensuite par B : annuler A refuse (conflit) et ne change rien', async () => {
    const root = repo('conflit', { 'commun.txt': 'c0\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 'A', () => write(root, 'commun.txt', 'par A\n'));
    await turn(m, 'B', () => write(root, 'commun.txt', 'par B\n'));
    const before = hash(root, 'commun.txt');
    expect(await m.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'conflict', files: ['commun.txt'] });
    expect(hash(root, 'commun.txt')).toBe(before);
    expect(m.getSessionTimeline('A').undoTarget?.state).toBe('applied');
    // B, dernier à l'avoir écrit, reste annulable.
    expect(await m.undoSessionTurn('B')).toMatchObject({ ok: true });
    expect(readFileSync(join(root, 'commun.txt'), 'utf8')).toBe('par A\n');
  });

  it('modification manuelle après le tour : conflit, aucun effet', async () => {
    const root = repo('manuel', { 'app.txt': 'v0\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 's', () => write(root, 'app.txt', 'v1\n'));
    write(root, 'app.txt', 'retouche à la main\n');
    expect(await m.undoSessionTurn('s')).toMatchObject({ ok: false, reason: 'conflict', files: ['app.txt'] });
    expect(readFileSync(join(root, 'app.txt'), 'utf8')).toBe('retouche à la main\n');
  });

  it('tours simultanés : l’attribution est impossible, annuler refuse', async () => {
    const root = repo('simultane', { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const m = getGhostSnapshotManager(root);
    const sa = await m.createSnapshot('A', { sessionId: 'A' });
    const sb = await m.createSnapshot('B', { sessionId: 'B' });
    write(root, 'a.txt', 'a1\n');
    write(root, 'b.txt', 'b1\n');
    await m.completeTurn(sa!.id);
    expect(await m.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'workspace-busy' });
    await m.completeTurn(sb!.id);
    expect(await m.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await m.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(m.getSessionTimeline('A').canUndo).toBe(false);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('b1\n');
  });
});

/**
 * Reprise 1 (revue Codex du 14/10) : deux CHEMINS pour un même dossier physique — `/d`, `/d/`, `/d/.`,
 * un lien symbolique — ou deux dossiers imbriqués d'un même dépôt (racine et sous-dossier). Avant, chaque
 * chaîne de chemin avait son gestionnaire, et la garde ne voyait que ses propres tours : annuler B
 * restaurait aussi le fichier de A et annonçait un succès.
 */
describe('E8 reprise 1 — chemins équivalents et dossiers imbriqués', () => {
  /** A puis B ouvrent leurs tours, se chevauchent, écrivent chacun un fichier, ferment. */
  async function overlapping(dirA: string, dirB: string, fileA: string, fileB: string, root: string) {
    const a = getGhostSnapshotManager(dirA);
    const b = getGhostSnapshotManager(dirB);
    const sa = await a.createSnapshot('A', { sessionId: 'A' });
    const sb = await b.createSnapshot('B', { sessionId: 'B' });
    write(root, fileA, 'écrit par A\n');
    await a.completeTurn(sa!.id);
    write(root, fileB, 'écrit par B\n');
    await b.completeTurn(sb!.id);
    return { a, b };
  }

  it.each([
    ['barre finale', (r: string) => `${r}/`],
    ['« /. » final', (r: string) => `${r}/.`],
    ['segment « .. »', (r: string) => `${r}/sub/..`],
  ])('%s : même gestionnaire ; tours chevauchés → refus sans effet, A intact', async (_name, alias) => {
    const root = repo('alias', { 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'sub/keep.txt': 'k\n' });
    expect(getGhostSnapshotManager(alias(root))).toBe(getGhostSnapshotManager(root));
    const { b } = await overlapping(root, alias(root), 'a.txt', 'b.txt', root);
    const before = hashes(root, ['a.txt', 'b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['a.txt', 'b.txt'])).toEqual(before);
  });

  it('lien symbolique vers le même dossier : même gestionnaire, refus sans effet', async () => {
    const root = repo('lien', { 'a.txt': 'a0\n', 'b.txt': 'b0\n' });
    const link = join(realpathSync(tmpdir()), `e8-lien-${process.pid}-${Date.now()}`);
    symlinkSync(root, link);
    roots.push(link);
    expect(getGhostSnapshotManager(link)).toBe(getGhostSnapshotManager(root));
    const { b } = await overlapping(root, link, 'a.txt', 'b.txt', root);
    const before = hashes(root, ['a.txt', 'b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['a.txt', 'b.txt'])).toEqual(before);
  });

  it('racine et sous-dossier, tours chevauchés : refus des deux côtés, aucun fichier modifié', async () => {
    const root = repo('imbrique', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    const { a, b } = await overlapping(root, join(root, 'sub'), 'sub/a.txt', 'sub/b.txt', root);
    const before = hashes(root, ['sub/a.txt', 'sub/b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(b.getSessionTimeline('B').canUndo).toBe(false);
    expect(hashes(root, ['sub/a.txt', 'sub/b.txt'])).toEqual(before);
  });

  it('lien symbolique vers un sous-dossier, tours chevauchés avec la racine : refus sans effet', async () => {
    const root = repo('lien-sous', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    const link = join(realpathSync(tmpdir()), `e8-lien-sous-${process.pid}-${Date.now()}`);
    symlinkSync(join(root, 'sub'), link);
    roots.push(link);
    const { b } = await overlapping(root, link, 'sub/a.txt', 'sub/b.txt', root);
    const before = hashes(root, ['sub/a.txt', 'sub/b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['sub/a.txt', 'sub/b.txt'])).toEqual(before);
  });

  it('racine en cours de tour pendant l’annulation d’un sous-dossier : workspace-busy, rien ne bouge', async () => {
    const root = repo('occupe', { 'sub/b.txt': 'b0\n', 'a.txt': 'a0\n' });
    const sub = getGhostSnapshotManager(join(root, 'sub'));
    await turn(sub, 'B', () => write(root, 'sub/b.txt', 'b1\n'));
    const top = getGhostSnapshotManager(root);
    await top.createSnapshot('A', { sessionId: 'A' });
    write(root, 'a.txt', 'a1\n');
    expect(await sub.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'workspace-busy' });
    expect(readFileSync(join(root, 'sub/b.txt'), 'utf8')).toBe('b1\n');
  });

  it('racine puis sous-dossier, tours successifs : annuler B ne retire que le fichier de B', async () => {
    const root = repo('successifs', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    await turn(getGhostSnapshotManager(root), 'A', () => write(root, 'sub/a.txt', 'a1\n'));
    const sub = getGhostSnapshotManager(join(root, 'sub'));
    await turn(sub, 'B', () => write(root, 'sub/b.txt', 'b1\n'));
    expect(await sub.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['b.txt'] });
    expect(readFileSync(join(root, 'sub/a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(root, 'sub/b.txt'), 'utf8')).toBe('b0\n');
  });

  it('deux dépôts distincts, tours simultanés : aucune fausse alerte, chacun s’annule seul', async () => {
    const r1 = repo('d1', { 'x.txt': 'x0\n' });
    const r2 = repo('d2', { 'x.txt': 'y0\n' });
    const m1 = getGhostSnapshotManager(r1);
    const m2 = getGhostSnapshotManager(r2);
    const s1 = await m1.createSnapshot('A', { sessionId: 'A' });
    const s2 = await m2.createSnapshot('B', { sessionId: 'B' });
    write(r1, 'x.txt', 'x1\n');
    write(r2, 'x.txt', 'y1\n');
    await m1.completeTurn(s1!.id);
    await m2.completeTurn(s2!.id);
    expect(await m2.undoSessionTurn('B')).toMatchObject({ ok: true });
    expect(readFileSync(join(r2, 'x.txt'), 'utf8')).toBe('y0\n');
    expect(readFileSync(join(r1, 'x.txt'), 'utf8')).toBe('x1\n');
  });

  it('sous-dossiers frères du même dépôt, tours simultanés : pas de recouvrement, chacun ne touche que son dossier', async () => {
    const root = repo('freres', { 'x/a.txt': 'a0\n', 'y/b.txt': 'b0\n' });
    const { a, b } = await overlapping(join(root, 'x'), join(root, 'y'), 'x/a.txt', 'y/b.txt', root);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['b.txt'] });
    expect(readFileSync(join(root, 'x/a.txt'), 'utf8')).toBe('écrit par A\n');
    expect(readFileSync(join(root, 'y/b.txt'), 'utf8')).toBe('b0\n');
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: true, files: ['a.txt'] });
    expect(readFileSync(join(root, 'x/a.txt'), 'utf8')).toBe('a0\n');
  });
});

describe('E8 reprise 1 — la chronologie dit pourquoi un tour n’est pas annulable', () => {
  it('tours chevauchés dans des dossiers imbriqués : undoBlockedBy = concurrent-turn ; tour libre : null', async () => {
    const root = repo('raison', { 'sub/a.txt': 'a0\n', 'sub/b.txt': 'b0\n' });
    const a = getGhostSnapshotManager(root);
    const b = getGhostSnapshotManager(join(root, 'sub'));
    const sa = await a.createSnapshot('A', { sessionId: 'A' });
    const sb = await b.createSnapshot('B', { sessionId: 'B' });
    expect(b.getSessionTimeline('B')).toMatchObject({ canUndo: false, undoBlockedBy: 'turn-running' });
    write(root, 'sub/a.txt', 'a1\n');
    await a.completeTurn(sa!.id);
    expect(a.getSessionTimeline('A')).toMatchObject({ canUndo: false, undoBlockedBy: 'workspace-busy' });
    write(root, 'sub/b.txt', 'b1\n');
    await b.completeTurn(sb!.id);
    expect(b.getSessionTimeline('B')).toMatchObject({ canUndo: false, undoBlockedBy: 'concurrent-turn' });
    // La raison affichée est celle que renvoie le clic, pour les deux fils.
    for (const [m, id] of [[a, 'A'], [b, 'B']] as const) {
      const shown = m.getSessionTimeline(id).undoBlockedBy;
      expect(await m.undoSessionTurn(id)).toMatchObject({ ok: false, reason: shown });
    }
    const solo = repo('libre', { 'x.txt': '0\n' });
    const m = getGhostSnapshotManager(solo);
    await turn(m, 'S', () => write(solo, 'x.txt', '1\n'));
    expect(m.getSessionTimeline('S')).toMatchObject({ canUndo: true, undoBlockedBy: null });
  });
});

/** Dépôt parent qui suit <child>/a.txt et <child>/b.txt, puis <child> devient lui-même un dépôt (cas des revues). */
function nested(name: string, child = 'inner'): { parent: string; inner: string } {
  const parent = repo(name, { [`${child}/a.txt`]: 'a0\n', [`${child}/b.txt`]: 'b0\n' });
  const inner = join(parent, child);
  git(inner, 'init', '-q');
  git(inner, 'config', 'user.email', 'e8@example.invalid');
  git(inner, 'config', 'user.name', 'E8');
  git(inner, 'add', '-A');
  git(inner, 'commit', '-q', '-m', 'inner');
  return { parent, inner };
}

async function overlappingTurns(dirA: string, dirB: string, writeA: () => void, writeB: () => void) {
  const a = getGhostSnapshotManager(dirA);
  const b = getGhostSnapshotManager(dirB);
  const sa = await a.createSnapshot('A', { sessionId: 'A' });
  const sb = await b.createSnapshot('B', { sessionId: 'B' });
  expect(sa, 'snapshot A').not.toBeNull();
  expect(sb, 'snapshot B').not.toBeNull();
  writeA();
  await a.completeTurn(sa!.id);
  writeB();
  await b.completeTurn(sb!.id);
  return { a, b };
}

describe('E8 reprise 2 — dépôts git imbriqués et lien suivi de « .. »', () => {
  it('dépôt enfant dans un dépôt parent, tours chevauchés : refus des deux côtés, aucun fichier modifié', async () => {
    const { parent, inner } = nested('imbrique-git');
    const { a, b } = await overlappingTurns(parent, inner,
      () => write(parent, 'inner/a.txt', 'écrit par A\n'),
      () => write(parent, 'inner/b.txt', 'écrit par B\n'));
    const before = hashes(parent, ['inner/a.txt', 'inner/b.txt']);
    expect(b.getSessionTimeline('B')).toMatchObject({ canUndo: false, undoBlockedBy: 'concurrent-turn' });
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(parent, ['inner/a.txt', 'inner/b.txt'])).toEqual(before);
  });

  it('tour en cours dans le dépôt parent : annuler dans le dépôt enfant → workspace-busy, rien ne bouge', async () => {
    const { parent, inner } = nested('imbrique-occupe');
    const b = getGhostSnapshotManager(inner);
    await turn(b, 'B', () => write(parent, 'inner/b.txt', 'b1\n'));
    await getGhostSnapshotManager(parent).createSnapshot('A', { sessionId: 'A' });
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'workspace-busy' });
    expect(readFileSync(join(parent, 'inner/b.txt'), 'utf8')).toBe('b1\n');
  });

  it('dépôt parent créé APRÈS le gestionnaire du dépôt enfant : la garde le voit quand même', async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'e8-parent-tardif-')));
    roots.push(top);
    const inner = join(top, 'inner');
    mkdirSync(inner);
    git(inner, 'init', '-q');
    git(inner, 'config', 'user.email', 'e8@example.invalid');
    git(inner, 'config', 'user.name', 'E8');
    write(inner, 'a.txt', 'a0\n');
    write(inner, 'b.txt', 'b0\n');
    git(inner, 'add', '-A');
    git(inner, 'commit', '-q', '-m', 'inner');
    const b = getGhostSnapshotManager(inner);
    git(top, 'init', '-q');
    const { a } = await overlappingTurns(top, inner,
      () => write(inner, 'a.txt', 'écrit par A\n'),
      () => write(inner, 'b.txt', 'écrit par B\n'));
    expect(getGhostSnapshotManager(inner)).toBe(b);
    const before = hashes(inner, ['a.txt', 'b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: false });
    expect(hashes(inner, ['a.txt', 'b.txt'])).toEqual(before);
  });

  it('tours successifs parent puis enfant : chacun s’annule seul, sans toucher le fichier de l’autre', async () => {
    const { parent, inner } = nested('imbrique-successifs');
    const a = getGhostSnapshotManager(parent);
    const b = getGhostSnapshotManager(inner);
    await turn(a, 'A', () => write(parent, 'inner/a.txt', 'a1\n'));
    await turn(b, 'B', () => write(parent, 'inner/b.txt', 'b1\n'));
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['b.txt'] });
    expect(readFileSync(join(parent, 'inner/a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(parent, 'inner/b.txt'), 'utf8')).toBe('b0\n');
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: true, files: ['inner/a.txt'] });
    expect(readFileSync(join(parent, 'inner/a.txt'), 'utf8')).toBe('a0\n');
  });

  it('deux dépôts frères dans un dépôt parent, tours simultanés : pas de refus excessif, chacun s’annule seul', async () => {
    const parent = repo('freres-git', { 'top.txt': 't\n' });
    for (const name of ['x', 'y']) {
      const dir = join(parent, name);
      mkdirSync(dir);
      git(dir, 'init', '-q');
      git(dir, 'config', 'user.email', 'e8@example.invalid');
      git(dir, 'config', 'user.name', 'E8');
      write(dir, 'f.txt', `${name}0\n`);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', name);
    }
    const { a, b } = await overlappingTurns(join(parent, 'x'), join(parent, 'y'),
      () => write(parent, 'x/f.txt', 'x1\n'),
      () => write(parent, 'y/f.txt', 'y1\n'));
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(readFileSync(join(parent, 'x/f.txt'), 'utf8')).toBe('x1\n');
    expect(readFileSync(join(parent, 'y/f.txt'), 'utf8')).toBe('y0\n');
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(readFileSync(join(parent, 'x/f.txt'), 'utf8')).toBe('x0\n');
  });

  /** base/real (dépôt, avec sub/) et base/alias → base/real/sub ; base n'est PAS un dépôt. */
  function linkToSub(): { real: string; alias: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'e8-lien-pp-')));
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
    return { real, alias };
  }

  it('lien vers un sous-dossier suivi de « .. » : le moteur travaille dans le dossier que le système désigne', async () => {
    const { real, alias } = linkToSub();
    const cwd = `${alias}/..`; // chaîne brute : join() la réduirait lexicalement
    expect(realpathSync.native(cwd)).toBe(real);
    expect(canonicalWorkspace(cwd)).toBe(real);
    const m = getGhostSnapshotManager(cwd);
    expect(m).toBe(getGhostSnapshotManager(real));
    await turn(m, 'B', () => write(real, 'f.txt', 'B changed\n'));
    expect(await m.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(readFileSync(join(real, 'f.txt'), 'utf8')).toBe('f0\n');
  });

  it('dossier pas encore créé derrière un lien suivi de « .. » : même identité avant et après sa création', () => {
    const { real, alias } = linkToSub();
    const cwd = `${alias}/../neuf/./x`;
    const before = canonicalWorkspace(cwd);
    expect(before).toBe(join(real, 'neuf', 'x'));
    mkdirSync(join(real, 'neuf', 'x'), { recursive: true });
    expect(canonicalWorkspace(cwd)).toBe(before);
  });

  it.each(['neuf\\dossier', process.platform === 'win32' ? 'neuf\\..\\local' : '..\\local'])('dossier absent « %s » : respecter les séparateurs natifs avant et après création', async (name) => {
    const { real, alias } = linkToSub();
    const cwd = `${alias}/../${name}`;
    const expected = join(real, name);
    const before = canonicalWorkspace(cwd);
    expect(before).toBe(expected);
    const manager = getGhostSnapshotManager(cwd);

    mkdirSync(expected, { recursive: true });
    expect(canonicalWorkspace(cwd)).toBe(realpathSync.native(cwd));
    expect(canonicalWorkspace(cwd)).toBe(before);
    expect(getGhostSnapshotManager(cwd)).toBe(manager);
    write(expected, 'f.txt', 'avant\n');
    const initial = hash(expected, 'f.txt');
    await turn(manager, 'B', () => write(expected, 'f.txt', 'après\n'));
    const changed = hash(expected, 'f.txt');
    expect(changed).not.toBe(initial);
    expect(await manager.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(hash(expected, 'f.txt')).toBe(initial);
    expect(await manager.redoSessionTurn('B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(hash(expected, 'f.txt')).toBe(changed);
  });
});

describe('E8 reprise 3 — noms qui commencent par « .. » (dossier ..inner, fichier ..result.txt)', () => {
  it('dépôt enfant « ..inner », tours chevauchés : refus des deux côtés, aucun fichier modifié', async () => {
    const { parent, inner } = nested('pp-imbrique', '..inner');
    const { a, b } = await overlappingTurns(parent, inner,
      () => write(parent, '..inner/a.txt', 'écrit par A\n'),
      () => write(parent, '..inner/b.txt', 'écrit par B\n'));
    const before = hashes(parent, ['..inner/a.txt', '..inner/b.txt']);
    expect(b.getSessionTimeline('B')).toMatchObject({ canUndo: false, undoBlockedBy: 'concurrent-turn' });
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(parent, ['..inner/a.txt', '..inner/b.txt'])).toEqual(before);
  });

  it('sous-dossier ordinaire « ..sub » du même dépôt, tours chevauchés : refus, rien ne bouge', async () => {
    const root = repo('pp-sub', { '..sub/a.txt': 'a0\n', '..sub/b.txt': 'b0\n' });
    const { b } = await overlappingTurns(root, join(root, '..sub'),
      () => write(root, '..sub/a.txt', 'écrit par A\n'),
      () => write(root, '..sub/b.txt', 'écrit par B\n'));
    const before = hashes(root, ['..sub/a.txt', '..sub/b.txt']);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, ['..sub/a.txt', '..sub/b.txt'])).toEqual(before);
  });

  it('tour en cours à la racine : annuler dans « ..sub » → workspace-busy', async () => {
    const root = repo('pp-occupe', { '..sub/b.txt': 'b0\n', 'a.txt': 'a0\n' });
    const sub = getGhostSnapshotManager(join(root, '..sub'));
    await turn(sub, 'B', () => write(root, '..sub/b.txt', 'b1\n'));
    await getGhostSnapshotManager(root).createSnapshot('A', { sessionId: 'A' });
    expect(await sub.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'workspace-busy' });
    expect(readFileSync(join(root, '..sub/b.txt'), 'utf8')).toBe('b1\n');
  });

  it('« ..x » et « x » sont frères : tours simultanés sans refus excessif', async () => {
    const root = repo('pp-freres', { '..x/f.txt': 'p0\n', 'x/f.txt': 'x0\n' });
    const { a, b } = await overlappingTurns(join(root, '..x'), join(root, 'x'),
      () => write(root, '..x/f.txt', 'p1\n'),
      () => write(root, 'x/f.txt', 'x1\n'));
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(await a.undoSessionTurn('A')).toMatchObject({ ok: true, files: ['f.txt'] });
    expect(readFileSync(join(root, '..x/f.txt'), 'utf8')).toBe('p0\n');
    expect(readFileSync(join(root, 'x/f.txt'), 'utf8')).toBe('x0\n');
  });

  it('création de « ..result.txt » annulée : le fichier n’existe plus ; rétablie : il revient', async () => {
    const root = repo('pp-creation', { 'keep.txt': 'k\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 'S', () => write(root, '..result.txt', 'créé\n'));
    expect(m.getSessionTimeline('S').undoTarget?.files).toEqual(['..result.txt']);
    expect(await m.undoSessionTurn('S')).toMatchObject({ ok: true, files: ['..result.txt'] });
    expect(existsSync(join(root, '..result.txt'))).toBe(false);
    expect(await m.redoSessionTurn('S')).toMatchObject({ ok: true, files: ['..result.txt'] });
    expect(readFileSync(join(root, '..result.txt'), 'utf8')).toBe('créé\n');
  });

  it('création dans un dossier « ..out/ » annulée : fichier supprimé et dossier vide élagué', async () => {
    const root = repo('pp-dossier', { 'keep.txt': 'k\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 'S', () => write(root, '..out/neuf.txt', 'n\n'));
    expect(await m.undoSessionTurn('S')).toMatchObject({ ok: true, files: ['..out/neuf.txt'] });
    expect(existsSync(join(root, '..out/neuf.txt'))).toBe(false);
    expect(existsSync(join(root, '..out'))).toBe(false);
    expect(existsSync(join(root, 'keep.txt'))).toBe(true);
  });
});

describe('E8 reprise 3 — classe des noms qui ressemblent au segment parent', () => {
  // Noms valides sous Linux qui commencent comme « .. » sans être le segment parent.
  // Trailing dots and backslashes cannot be literal Windows directory names.
  const NAMES = [process.platform === 'win32' ? '...dots' : '...', '.. espace',
    process.platform === 'win32' ? '..anti' : '..\\anti', '..inner', '..a..b'];

  it.each(NAMES)('sous-dossier « %s », tours chevauchés avec la racine : refus, rien ne bouge', async (name) => {
    const root = repo('classe', { [`${name}/a.txt`]: 'a0\n', [`${name}/b.txt`]: 'b0\n' });
    const { b } = await overlappingTurns(root, join(root, name),
      () => write(root, `${name}/a.txt`, 'écrit par A\n'),
      () => write(root, `${name}/b.txt`, 'écrit par B\n'));
    const before = hashes(root, [`${name}/a.txt`, `${name}/b.txt`]);
    expect(await b.undoSessionTurn('B')).toMatchObject({ ok: false, reason: 'concurrent-turn' });
    expect(hashes(root, [`${name}/a.txt`, `${name}/b.txt`])).toEqual(before);
  });

  it.each(NAMES)('fichier créé « %s.txt » : annulé, il n’existe plus', async (name) => {
    const root = repo('classe-creation', { 'keep.txt': 'k\n' });
    const m = getGhostSnapshotManager(root);
    await turn(m, 'S', () => write(root, `${name}.txt`, 'créé\n'));
    expect(await m.undoSessionTurn('S')).toMatchObject({ ok: true, files: [`${name}.txt`] });
    expect(existsSync(join(root, `${name}.txt`))).toBe(false);
  });
});

