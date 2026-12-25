import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReplayCommand } from '../../src/commands/replay.js';
import { SessionTimeline } from '../../src/sessions/timeline.js';
import { captureAndSaveTimelineSnapshot, restoreTimelineSnapshot } from '../../src/sessions/timeline-snapshot.js';

/**
 * Voie persistée de `buddy replay` : aucun checkpointManager injecté, vrais
 * fichiers, vrais snapshots sur disque, vraie timeline.
 */
describe('replay --restore-mode sur la voie persistée', () => {
  let tempDir: string;
  let repo: string;
  let timeline: SessionTimeline;
  let previousHome: string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;
  const SESSION = 'modes-session';

  const entry = (turn: number, checkpointId: string) => timeline.record({
    turn, ts: `2026-11-16T10:0${turn}:00.000Z`, role: 'assistant', textPreview: `turn ${turn}`,
    toolCalls: [], filesTouched: [], checkpointId,
  });

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-modes-'));
    repo = path.join(tempDir, 'toy');
    fs.mkdirSync(repo);
    previousHome = process.env.HOME;
    process.env.HOME = path.join(tempDir, 'home');
    fs.mkdirSync(process.env.HOME, { recursive: true });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    timeline = new SessionTimeline(SESSION, { directory: path.join(tempDir, 'timelines') });

    fs.writeFileSync(path.join(repo, 'a.txt'), 'a0');
    await entry(1, captureAndSaveTimelineSnapshot({ sessionId: SESSION, turn: 1, cwd: repo }).id);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a1');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b1');
    await entry(2, captureAndSaveTimelineSnapshot({ sessionId: SESSION, turn: 2, cwd: repo }).id);
  });

  afterEach(() => {
    logSpy.mockRestore();
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    try { fs.chmodSync(path.join(repo, 'locked'), 0o755); } catch { /* absent */ }
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const run = (...extra: string[]) => createReplayCommand({ timeline })
    .exitOverride()
    .configureOutput({ writeErr: () => undefined })
    .parseAsync(['node', 'replay', SESSION, '--at', '1', '--yes', ...extra]);
  const turns = async () => (await timeline.list(SESSION)).map(e => e.turn);

  it('files : réécrit les fichiers capturés, ne supprime rien, garde l’historique', async () => {
    await run('--restore-mode', 'files');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a0');
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
    expect(await turns()).toEqual([1, 2]);
  });

  it('instant : arbre du tour 1, B retiré, historique postérieur retiré', async () => {
    await run('--restore-mode', 'instant');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a0');
    expect(fs.existsSync(path.join(repo, 'b.txt'))).toBe(false);
    expect(await turns()).toEqual([1]);
  });

  it('option absente : comportement historique (B retiré, historique gardé)', async () => {
    await run();
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a0');
    expect(fs.existsSync(path.join(repo, 'b.txt'))).toBe(false);
    expect(await turns()).toEqual([1, 2]);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'nope'])(
    'refuse la valeur %s sans toucher aux fichiers',
    async (value) => {
      await expect(run('--restore-mode', value)).rejects.toThrow();
      expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a1');
      expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
      expect(await turns()).toEqual([1, 2]);
    },
  );

  it('instant : échec réel au commit → fichiers déjà supprimés remis, historique et timeline intacts', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    // Turn 3 : deux fichiers créés après le tour 1 ; le second dans un dossier verrouillé.
    const locked = path.join(repo, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(repo, 'a-late.txt'), 'late');
    fs.writeFileSync(path.join(locked, 'n.txt'), 'n1');
    fs.chmodSync(locked, 0o555);
    await expect(run('--restore-mode', 'instant')).rejects.toThrow(/n\.txt/);
    expect(fs.readFileSync(path.join(repo, 'a-late.txt'), 'utf8')).toBe('late');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a1');
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
    expect(fs.readFileSync(path.join(locked, 'n.txt'), 'utf8')).toBe('n1');
    expect(await turns()).toEqual([1, 2]);
    expect(fs.readdirSync(repo).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it('files : échec réel au staging → rien de touché', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    // Le tour 1 capture locked/k.txt ; on le fait réécrire dans un dossier verrouillé.
    const locked = path.join(repo, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'k.txt'), 'k0');
    const snap = captureAndSaveTimelineSnapshot({ sessionId: SESSION, turn: 3, cwd: repo });
    await entry(3, snap.id);
    fs.writeFileSync(path.join(locked, 'k.txt'), 'k1');
    fs.chmodSync(locked, 0o555);
    await expect(createReplayCommand({ timeline }).exitOverride().parseAsync(
      ['node', 'replay', SESSION, '--at', '3', '--yes', '--restore-mode', 'files'],
    )).rejects.toThrow(/k\.txt/);
    expect(fs.readFileSync(path.join(locked, 'k.txt'), 'utf8')).toBe('k1');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a1');
    expect(fs.readdirSync(locked)).toEqual(['k.txt']);
    expect(fs.readdirSync(repo).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each(['files', 'instant'] as const)(
    '%s : une sauvegarde illisible est refusée avant toute mutation, même si un autre chemin est un dossier',
    (mode) => {
      const a = path.join(repo, 'a.txt');
      const z = path.join(repo, 'z.txt');
      fs.writeFileSync(z, 'z0');
      const snapshot = captureAndSaveTimelineSnapshot({ sessionId: SESSION, turn: 3, cwd: repo });
      fs.writeFileSync(a, 'valuable-current-data');
      fs.chmodSync(a, 0);
      fs.unlinkSync(z);
      fs.mkdirSync(z);
      try {
        const result = restoreTimelineSnapshot(snapshot.id, undefined, { mode });
        expect(result.success).toBe(false);
        expect(fs.existsSync(a)).toBe(true);
        expect(fs.statSync(a).mode & 0o777).toBe(0);
        fs.chmodSync(a, 0o600);
        expect(fs.readFileSync(a, 'utf8')).toBe('valuable-current-data');
        expect(result.restored).toEqual([]);
        expect(result.errors.join('\n')).toMatch(/capture.*a\.txt/i);
        expect(fs.statSync(z).isDirectory()).toBe(true);
        expect(fs.readdirSync(repo).filter(f => f.endsWith('.tmp'))).toEqual([]);
      } finally {
        if (fs.existsSync(a)) fs.chmodSync(a, 0o600);
      }
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'instant : refus d’écriture de timeline → A, B et historique strictement inchangés',
    async () => {
      const directory = path.join(tempDir, 'timelines');
      const file = path.join(directory, `${SESSION}.jsonl`);
      const before = fs.readFileSync(file);
      fs.chmodSync(directory, 0o555);
      try {
        await expect(run('--restore-mode', 'instant')).rejects.toThrow(/EACCES|EPERM/);
        expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a1');
        expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
        expect(fs.readFileSync(file)).toEqual(before);
        expect(await turns()).toEqual([1, 2]);
        expect(fs.readdirSync(directory)).toEqual([`${SESSION}.jsonl`]);
        expect(fs.readdirSync(repo).sort()).toEqual(['a.txt', 'b.txt']);
      } finally {
        fs.chmodSync(directory, 0o755);
      }
    },
  );

  it('instant : refuse une timeline malformée au lieu de la purger partiellement', async () => {
    const file = path.join(tempDir, 'timelines', `${SESSION}.jsonl`);
    fs.appendFileSync(file, '{"turn":3,');
    const before = fs.readFileSync(file);
    await expect(run('--restore-mode', 'instant')).rejects.toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('a1');
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
  });

  it('files : un dossier à la place d’un fichier bloque toute restauration', async () => {
    fs.unlinkSync(path.join(repo, 'a.txt'));
    fs.mkdirSync(path.join(repo, 'a.txt'));
    await expect(run('--restore-mode', 'files')).rejects.toThrow(/not a regular file/);
    expect(fs.statSync(path.join(repo, 'a.txt')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('b1');
    expect(await turns()).toEqual([1, 2]);
  });

  it.skipIf(process.platform === 'win32')('files : refuse de remplacer un lien symbolique', async () => {
    const target = path.join(tempDir, 'outside.txt');
    fs.writeFileSync(target, 'outside-data');
    fs.unlinkSync(path.join(repo, 'a.txt'));
    fs.symlinkSync(target, path.join(repo, 'a.txt'));
    await expect(run('--restore-mode', 'files')).rejects.toThrow(/not a regular file/);
    expect(fs.readlinkSync(path.join(repo, 'a.txt'))).toBe(target);
    expect(fs.readFileSync(target, 'utf8')).toBe('outside-data');
    expect(await turns()).toEqual([1, 2]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'instant : un échec retire aussi les répertoires imbriqués créés au staging', async () => {
      const nested = path.join(repo, 'missing', 'nested');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'saved.txt'), 'saved');
      const snapshot = captureAndSaveTimelineSnapshot({ sessionId: SESSION, turn: 3, cwd: repo });
      await entry(3, snapshot.id);
      fs.rmSync(path.join(repo, 'missing'), { recursive: true });
      const locked = path.join(repo, 'locked');
      fs.mkdirSync(locked);
      fs.writeFileSync(path.join(locked, 'late.txt'), 'late');
      fs.chmodSync(locked, 0o555);
      await expect(createReplayCommand({ timeline }).exitOverride().parseAsync(
        ['node', 'replay', SESSION, '--at', '3', '--yes', '--restore-mode', 'instant'],
      )).rejects.toThrow(/late\.txt/);
      expect(fs.existsSync(path.join(repo, 'missing'))).toBe(false);
      expect(fs.readFileSync(path.join(locked, 'late.txt'), 'utf8')).toBe('late');
      expect(await turns()).toEqual([1, 2, 3]);
    },
  );
});
