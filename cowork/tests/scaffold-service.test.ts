import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCoreModule } from '../src/main/utils/core-loader.js';
import { ScaffoldService } from '../src/main/studio/scaffold-service.js';

vi.mock('../src/main/utils/core-loader.js', () => ({
  loadCoreModule: vi.fn(),
}));

const mockedLoadCoreModule = vi.mocked(loadCoreModule);

// Generation now requires a trusted workspace (F15/F16): use a real one.
let ws: string;

beforeEach(() => {
  mockedLoadCoreModule.mockReset();
  ws = realpathSync(mkdtempSync(path.join(tmpdir(), 'cb-scaffold-ws-')));
  mkdirSync(path.join(ws, 'ws'));
});

afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

const trusted = () => new ScaffoldService({ trustedRoots: () => [ws] });

describe('ScaffoldService', () => {
  it('lists the built-in App Studio templates', () => {
    const service = new ScaffoldService();

    expect(service.listTemplates().map((template) => template.id)).toEqual([
      'react-tailwind',
      'react-ts',
      'express-api',
      'node-cli',
      'expo-rn',
    ]);
    expect(service.listTemplates().length).toBeGreaterThanOrEqual(5);
  });

  it('delegates generation to the core TemplateEngine', async () => {
    const generate = vi.fn().mockResolvedValue({
      success: true,
      projectPath: path.join(ws, 'my-app'),
      filesCreated: ['package.json', 'src/App.tsx'],
    });
    mockedLoadCoreModule.mockResolvedValue({ getTemplateEngine: () => ({ generate }) });
    const service = trusted();

    await expect(service.scaffoldProject({
      template: 'react-ts',
      targetDir: path.join(ws, 'my-app'),
      vars: { description: 'Demo app' },
    })).resolves.toEqual({
      ok: true,
      data: { projectDir: path.join(ws, 'my-app'), files: ['package.json', 'src/App.tsx'] },
    });
    expect(generate).toHaveBeenCalledWith({
      template: 'react-ts',
      projectName: 'my-app',
      outputDir: ws,
      variables: { description: 'Demo app', projectName: 'my-app' },
    });
  });

  it('lands the project EXACTLY in targetDir even when vars.projectName differs', async () => {
    // Regression: the core engine builds `join(outputDir, projectName)`, so the
    // directory name must be basename(targetDir) — not vars.projectName — or the
    // project lands in the wrong folder (/home/user/ws/app instead of the
    // /home/user/ws/my-cool-app the user picked). The chosen name still drives
    // interpolation (package.json name, README) via the variable.
    const generate = vi.fn().mockResolvedValue({
      success: true,
      projectPath: path.join(ws, 'ws', 'my-cool-app'),
      filesCreated: ['package.json'],
    });
    mockedLoadCoreModule.mockResolvedValue({ getTemplateEngine: () => ({ generate }) });
    const service = trusted();

    await service.scaffoldProject({
      template: 'node-cli',
      targetDir: path.join(ws, 'ws', 'my-cool-app'),
      vars: { projectName: 'app', description: 'Tool' },
    });

    expect(generate).toHaveBeenCalledWith({
      template: 'node-cli',
      // Directory name = basename(targetDir) so join(outputDir, projectName) === targetDir.
      projectName: 'my-cool-app',
      outputDir: path.join(ws, 'ws'),
      // Interpolation keeps the user's chosen name.
      variables: { projectName: 'app', description: 'Tool' },
    });
  });
});
