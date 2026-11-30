/**
 * Relecture indépendante (17/10/2026) : la tâche de code a tourné avec un
 * TMPDIR qui pointait vers un dossier inexistant. Chaque `os.tmpdir()` des
 * tests du modèle renvoyait ce chemin, `mkdtempSync` échouait en ENOENT, et le
 * modèle a passé sept minutes à chercher pourquoi. Au démarrage, la CLI crée le
 * dossier déclaré s'il manque, ou retire TMPDIR s'il est inutilisable.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensureUsableTmpdir } from '../../src/utils/tmpdir-guard.js';

describe('ensureUsableTmpdir', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tmpdir-guard-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('does nothing when TMPDIR is unset or already a directory', () => {
    expect(ensureUsableTmpdir({}).action).toBe('none');
    const env: NodeJS.ProcessEnv = { TMPDIR: root };
    expect(ensureUsableTmpdir(env).action).toBe('none');
    expect(env.TMPDIR).toBe(root);
  });

  it('creates a missing TMPDIR so os.tmpdir() works for commands and tests', () => {
    const missing = path.join(root, 'tmp', 'nested');
    const env: NodeJS.ProcessEnv = { TMPDIR: missing };

    const repair = ensureUsableTmpdir(env);

    expect(repair).toMatchObject({ action: 'created', path: missing });
    expect(fs.statSync(missing).isDirectory()).toBe(true);
    expect(env.TMPDIR).toBe(missing);
  });

  it('unsets a TMPDIR that is a file, so the system default applies', () => {
    const file = path.join(root, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    const env: NodeJS.ProcessEnv = { TMPDIR: file };

    const repair = ensureUsableTmpdir(env);

    expect(repair.action).toBe('unset');
    expect(repair.reason).toMatch(/not a directory/);
    expect(env.TMPDIR).toBeUndefined();
  });

  it('unsets a TMPDIR that cannot be created', () => {
    const file = path.join(root, 'blocker');
    fs.writeFileSync(file, 'x');
    const env: NodeJS.ProcessEnv = { TMPDIR: path.join(file, 'child') };

    const repair = ensureUsableTmpdir(env);

    expect(repair.action).toBe('unset');
    expect(env.TMPDIR).toBeUndefined();
  });
});
