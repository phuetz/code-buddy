import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCoreModule } from '../src/main/utils/core-loader.js';
import { ScaffoldService } from '../src/main/studio/scaffold-service.js';

vi.mock('../src/main/utils/core-loader.js', () => ({
  loadCoreModule: vi.fn(),
}));

const mockedLoadCoreModule = vi.mocked(loadCoreModule);

/**
 * F15/F16: the template must refuse a destination that the user did not pick
 * inside a trusted workspace, before anything is written. The fake engine
 * writes a real file so that a missing check is visible on disk.
 */
let base: string;
let trusted: string;
let outside: string;
let generate: ReturnType<typeof vi.fn>;

beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'cb-scaffold-confine-'));
  trusted = path.join(base, 'confiance');
  outside = path.join(base, 'dehors');
  mkdirSync(trusted);
  mkdirSync(outside);
  generate = vi.fn(async (options: { outputDir: string; projectName: string }) => {
    const projectPath = path.join(options.outputDir, options.projectName);
    mkdirSync(projectPath, { recursive: true });
    writeFileSync(path.join(projectPath, 'package.json'), '{}');
    return { success: true, projectPath, filesCreated: ['package.json'] };
  });
  mockedLoadCoreModule.mockReset();
  mockedLoadCoreModule.mockResolvedValue({ getTemplateEngine: () => ({ generate }) });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function service(): ScaffoldService {
  return new ScaffoldService({ trustedRoots: () => [trusted] });
}

describe('App Studio template destination (F15/F16)', () => {
  it('valid witness: creates the project inside a trusted workspace', async () => {
    const target = path.join(trusted, 'recette-kiwi');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result).toMatchObject({ ok: true });
    expect(existsSync(path.join(target, 'package.json'))).toBe(true);
  });

  it('refuses a relative target (no workspace chosen) before any write', async () => {
    const cwdBefore = readdirSync(process.cwd());
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: 'page-de-recette-kiwi' });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(readdirSync(process.cwd())).toEqual(cwdBefore);
  });

  it('refuses a target outside the trusted roots before any write', async () => {
    const target = path.join(outside, 'app');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result).toMatchObject({ ok: false });
    expect(generate).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a target that climbs out with ..', async () => {
    const target = path.join(trusted, '..', 'dehors', 'app');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('canary symlink: refuses a parent folder that is a link leaving the trusted root', async () => {
    symlinkSync(outside, path.join(trusted, 'lien-canari'));
    const target = path.join(trusted, 'lien-canari', 'app');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('canary symlink: refuses a target that is itself a link', async () => {
    symlinkSync(outside, path.join(trusted, 'cible-canari'));
    const target = path.join(trusted, 'cible-canari');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a target folder that already holds files', async () => {
    const target = path.join(trusted, 'existant');
    mkdirSync(target);
    writeFileSync(path.join(target, 'garder.txt'), 'x');
    const result = await service().scaffoldProject({ template: 'react-ts', targetDir: target });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it('refuses everything when no trusted workspace is wired', async () => {
    const result = await new ScaffoldService().scaffoldProject({
      template: 'react-ts',
      targetDir: path.join(trusted, 'app'),
    });
    expect(result.ok).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });
});
