import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-instant-')); });
afterEach(() => {
  fs.chmodSync(dir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A modifié (cp1), B créé puis modifié (cp2, cp3) : le scénario de la mission. */
function scenario() {
  const a = path.join(dir, 'a.txt'), b = path.join(dir, 'b.txt');
  fs.writeFileSync(a, 'a0');
  const manager = new CheckpointManager();
  const cp1 = manager.checkpointBeforeEdit(a); fs.writeFileSync(a, 'a1');
  const cp2 = manager.checkpointBeforeCreate(b); fs.writeFileSync(b, 'b1');
  const cp3 = manager.checkpointBeforeEdit(b); fs.writeFileSync(b, 'b2');
  return { a, b, manager, cp1, cp2, cp3 };
}

describe('rewindTo mode « instant »', () => {
  it('remet A=a0, retire B (créé après) et purge l’historique postérieur', () => {
    const { a, b, manager, cp1 } = scenario();
    const result = manager.rewindTo(cp1.id, { mode: 'instant' });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(a, 'utf8')).toBe('a0');
    expect(fs.existsSync(b)).toBe(false);
    expect(manager.getCheckpoints().map(cp => cp.id)).toEqual([cp1.id]);
  });

  it('le mode « fichiers » par défaut reste inchangé (B conservé, historique gardé)', () => {
    const { a, b, manager, cp1, cp2, cp3 } = scenario();
    expect(manager.rewindTo(cp1.id).success).toBe(true);
    expect(fs.readFileSync(a, 'utf8')).toBe('a0');
    expect(fs.readFileSync(b, 'utf8')).toBe('b2');
    expect(manager.getCheckpoints().map(cp => cp.id)).toEqual([cp1.id, cp2.id, cp3.id]);
  });

  it('revenir à l’instant 2 : A reste a1, B absent', () => {
    const { a, b, manager, cp2 } = scenario();
    expect(manager.rewindTo(cp2.id, { mode: 'instant' }).success).toBe(true);
    expect(fs.readFileSync(a, 'utf8')).toBe('a1');
    expect(fs.existsSync(b)).toBe(false);
  });

  it('un fichier supprimé après le checkpoint revient', () => {
    const f = path.join(dir, 'f.txt'); fs.writeFileSync(f, 'f0');
    const manager = new CheckpointManager();
    const cp = manager.checkpointBeforeEdit(f); fs.rmSync(f);
    expect(manager.rewindTo(cp.id, { mode: 'instant' }).success).toBe(true);
    expect(fs.readFileSync(f, 'utf8')).toBe('f0');
  });

  it('échec réel (dossier non inscriptible) : rien purgé, fichiers déjà touchés remis, erreur rendue', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const sub = path.join(dir, 'locked'); fs.mkdirSync(sub);
    const a = path.join(dir, 'a.txt'), l = path.join(sub, 'l.txt');
    fs.writeFileSync(a, 'a0'); fs.writeFileSync(l, 'l0');
    const manager = new CheckpointManager();
    const cp1 = manager.checkpointBeforeEdit(a); fs.writeFileSync(a, 'a1');
    manager.checkpointBeforeEdit(l); fs.writeFileSync(l, 'l1');
    fs.chmodSync(sub, 0o555);
    try {
      const result = manager.rewindTo(cp1.id, { mode: 'instant' });
      expect(result.success).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(fs.readFileSync(a, 'utf8')).toBe('a1');
      expect(fs.readFileSync(l, 'utf8')).toBe('l1');
      expect(manager.getCheckpoints()).toHaveLength(2);
      expect(fs.readdirSync(dir).filter(n => n.includes('.tmp'))).toEqual([]);
    } finally { fs.chmodSync(sub, 0o755); }
  });

  it('échec au commit (suppression refusée) : A déjà réécrit est remis à a1, historique gardé', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const sub = path.join(dir, 'locked'); fs.mkdirSync(sub);
    const a = path.join(dir, 'a.txt'), n = path.join(sub, 'n.txt');
    fs.writeFileSync(a, 'a0');
    const manager = new CheckpointManager();
    const cp1 = manager.checkpointBeforeEdit(a); fs.writeFileSync(a, 'a1');
    manager.checkpointBeforeCreate(n); fs.writeFileSync(n, 'n1');
    fs.chmodSync(sub, 0o555);
    try {
      const result = manager.rewindTo(cp1.id, { mode: 'instant' });
      expect(result.success).toBe(false);
      expect(result.errors.join('\n')).toContain('n.txt');
      expect(fs.readFileSync(a, 'utf8')).toBe('a1');
      expect(fs.readFileSync(n, 'utf8')).toBe('n1');
      expect(manager.getCheckpoints()).toHaveLength(2);
      expect(fs.readdirSync(dir).filter(f => f.includes('.tmp'))).toEqual([]);
    } finally { fs.chmodSync(sub, 0o755); }
  });

  it('échec au commit : le dossier créé pour une restauration est retiré', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const sub = path.join(dir, 'locked'); fs.mkdirSync(sub);
    const gone = path.join(dir, 'gone', 'deep.txt'), n = path.join(sub, 'n.txt');
    fs.mkdirSync(path.dirname(gone)); fs.writeFileSync(gone, 'g0');
    const manager = new CheckpointManager();
    const cp1 = manager.checkpointBeforeEdit(gone);
    fs.rmSync(path.dirname(gone), { recursive: true });
    manager.checkpointBeforeCreate(n); fs.writeFileSync(n, 'n1');
    fs.chmodSync(sub, 0o555);
    try {
      expect(manager.rewindTo(cp1.id, { mode: 'instant' }).success).toBe(false);
      expect(fs.existsSync(path.join(dir, 'gone'))).toBe(false);
      expect(manager.getCheckpoints()).toHaveLength(2);
    } finally { fs.chmodSync(sub, 0o755); }
  });
});
