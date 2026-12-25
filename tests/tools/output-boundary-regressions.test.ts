import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFigmaCommand } from '../../src/commands/figma.js';
import { FigmaImportTool } from '../../src/tools/figma-import-tool.js';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';
import { ClipboardTool } from '../../src/tools/clipboard-tool.js';
import { pathsOfToolCall } from '../../src/security/permission-modes.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawnSync: vi.fn((command: string, args: string[]) => {
    if (command === 'pngpaste' || command === 'powershell') {
      fs.writeFileSync(args[args.length - 1]!, 'image fixture');
    }
    return { status: 0, signal: null, pid: 0, stdout: Buffer.from('image fixture'), stderr: Buffer.alloc(0), output: [] };
  }),
  execSync: vi.fn(() => Buffer.alloc(0)),
}));

let root: string;
let workspace: string;
let outside: string;
let cwd: string;
let jsonPath: string;

beforeEach(() => {
  cwd = process.cwd();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'output-regressions-')));
  workspace = path.join(root, 'workspace');
  outside = path.join(root, 'outside');
  for (const directory of [workspace, outside, path.join(workspace, '.git/hooks'), path.join(root, 'home/.ssh')]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  jsonPath = path.join(workspace, 'figma.json');
  fs.writeFileSync(jsonPath, JSON.stringify({ name: 'fixture', document: { id: '0:0', name: 'Doc', type: 'DOCUMENT', children: [] } }));
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace });
  process.chdir(workspace);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(cwd);
  resetWorkspaceIsolation();
  fs.rmSync(root, { recursive: true, force: true });
});

const tools = [
  { name: 'figma_import', file: 'IMPORT-REPORT.md', run: (dir: string) => new FigmaImportTool().execute({ jsonPath, outDir: dir }) },
  { name: 'computer_control', file: 'audit.json', run: (dir: string) => new ComputerControlTool().execute({ action: 'export_audit_log', confirmDangerous: true, exportAuditPath: path.join(dir, 'audit.json') }) },
  { name: 'clipboard', file: 'image.png', run: (dir: string) => new ClipboardTool().readImage(path.join(dir, 'image.png')) },
];

describe('destinations des outils agent : matrice des sorties oubliées', () => {
  // Seul le fournisseur du presse-papiers est simulé, jamais le VFS ni la garde.

  for (const tool of tools) {
    for (const target of ['dehors', 'ssh', 'git', 'relatif', 'lien', 'écrasement'] as const) {
      it(`${tool.name} refuse ${target} sans écriture`, async () => {
        let dest = outside;
        if (target === 'ssh') dest = path.join(root, 'home/.ssh');
        if (target === 'git') dest = path.join(workspace, '.git/hooks');
        if (target === 'relatif') dest = '../outside';
        if (target === 'lien') {
          dest = path.join(workspace, 'lien');
          fs.symlinkSync(outside, dest, 'junction');
        }
        const sentinel = path.join(path.resolve(dest), tool.file);
        if (target === 'écrasement') fs.writeFileSync(sentinel, 'original');
        const result = await tool.run(dest);
        expect(result.success, result.error).toBe(false);
        expect(result.error).toMatch(/refused|not allowed|protected|protégé/i);
        expect(fs.readdirSync(path.resolve(dest))).toEqual(target === 'écrasement' ? [tool.file] : []);
        if (target === 'écrasement') expect(fs.readFileSync(sentinel, 'utf8')).toBe('original');
      });
    }

    it(`${tool.name} écrit dans le workspace`, async () => {
      const dest = path.join(workspace, 'sortie');
      fs.mkdirSync(dest);
      const result = await tool.run(dest);
      expect(result.success, result.error).toBe(true);
      expect(fs.statSync(path.join(dest, tool.file)).size).toBeGreaterThan(0);
    });
  }

  it('figma_import refuse un sous-dossier généré qui traverse un lien', async () => {
    const dest = path.join(workspace, 'sortie');
    fs.mkdirSync(dest);
    fs.symlinkSync(outside, path.join(dest, 'src'), 'junction');
    const result = await new FigmaImportTool().execute({ jsonPath, outDir: dest });
    expect(result.success, result.error).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('figma_import refuse aussi un fichier de thème lié hors workspace', async () => {
    const dest = path.join(workspace, 'sortie');
    fs.mkdirSync(dest);
    const sentinel = path.join(outside, 'design.md');
    fs.writeFileSync(sentinel, 'original');
    fs.symlinkSync(sentinel, path.join(dest, 'DESIGN.md'));
    const result = await new FigmaImportTool().execute({ jsonPath, outDir: dest, designSystemId: 'figma' });
    expect(result.success, result.error).toBe(false);
    expect(result.error).toMatch(/refused/);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('original');
  });
});

it('la collecte des chemins inclut exportAuditPath pour la confiance', () => {
  expect(pathsOfToolCall({ action: 'export_audit_log', exportAuditPath: '../audit.json' }, 'computer_control')).toEqual(['../audit.json']);
});

it('la CLI Figma écrit dans le dossier hors workspace choisi par l’humain', async () => {
  const previousExitCode = process.exitCode;
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    await createFigmaCommand({ cwd: workspace, stdout: s => stdout.push(s), stderr: s => stderr.push(s) })
      .exitOverride().parseAsync(['import', '--json', jsonPath, '--out', outside], { from: 'user' });
    expect(stderr).toEqual([]);
    expect(stdout.join('\n')).toContain('Wrote');
    expect(fs.statSync(path.join(outside, 'IMPORT-REPORT.md')).size).toBeGreaterThan(0);
  } finally {
    process.exitCode = previousExitCode;
  }
});
