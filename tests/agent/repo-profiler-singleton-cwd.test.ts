/**
 * C3 (vague 2, 24/11/2026) : `getRepoProfiler()` gardait le dossier courant de son PREMIER
 * appel. Après un changement de dossier, l'agent profilait donc l'ancien dépôt et ses écritures
 * atomiques (`.codebuddy/repoProfile.json`, `.codebuddy/code-graph.json`) recréaient, par un
 * mkdir récursif, un dossier déjà supprimé : les tests d'audit n° 1 et n° 17 laissaient ainsi
 * `tmp/cb-audit-*` dans l'arbre (tracé par strace), et le prompt du second dépôt recevait le
 * profil du premier.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRepoProfiler } from '../../src/agent/repo-profiler.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/knowledge/workspace-indexer.js', () => ({
  getWorkspaceIndexer: vi.fn(() => ({ initialize: vi.fn(async () => {}), startIndexing: vi.fn(async () => {}) })),
}));

function makeProject(base: string, name: string): string {
  const project = path.join(base, name);
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name, scripts: { test: 'vitest' } }));
  fs.writeFileSync(path.join(project, 'src', 'index.ts'), 'export const value = 1;\n');
  return project;
}

describe('getRepoProfiler suit le dossier courant', () => {
  let base: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('repo-profiler-cwd-');
    vi.stubEnv('CODEBUDDY_HEADLESS', 'false');
    vi.stubEnv('CODEBUDDY_REPO_PROFILE_READONLY', '');
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    removeTestDir(base);
  });

  it('ne réécrit pas un dépôt précédent supprimé et profile le dépôt courant', async () => {
    const first = makeProject(base, 'premier');
    process.chdir(first);
    expect((await getRepoProfiler().getProfile({ backgroundIndexing: false })).name).toBe('premier');
    process.chdir(previousCwd);
    removeTestDir(first);

    const second = makeProject(base, 'second');
    process.chdir(second);
    const profile = await getRepoProfiler().getProfile({ backgroundIndexing: false });

    expect(profile.name).toBe('second');
    expect(fs.existsSync(first), 'le dépôt supprimé a été recréé').toBe(false);
    expect(fs.existsSync(path.join(second, '.codebuddy', 'repoProfile.json'))).toBe(true);
  });

  it('un chemin explicite reste prioritaire', async () => {
    const explicit = makeProject(base, 'explicite');
    const current = makeProject(base, 'courant');
    process.chdir(current);
    expect((await getRepoProfiler(explicit).getProfile({ backgroundIndexing: false })).name).toBe('explicite');
    expect((await getRepoProfiler().getProfile({ backgroundIndexing: false })).name).toBe('courant');
    expect(os.homedir()).not.toBe(current);
  });
});
