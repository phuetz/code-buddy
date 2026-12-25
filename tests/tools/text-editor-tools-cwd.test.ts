/**
 * Registry file tools must resolve RELATIVE paths against the execution
 * context's cwd (the embedded engine's session workingDirectory), not the
 * host process cwd. Regression for the live Cowork incident: an App Studio
 * generation scoped to /tmp/e2e-meteo3 wrote `index.html` into the Electron
 * launch dir and overwrote cowork's own vite entry.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import {
  CreateFileTool,
  StrReplaceEditorTool,
  ViewFileTool,
  resetTextEditorInstance,
} from '../../src/tools/registry/text-editor-tools.js';

let sessionCwd: string;
let hostWorkspace: string;

beforeAll(() => {
  ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
  sessionCwd = mkdtempSync(join(tmpdir(), 'tools-cwd-test-'));
  // Model the embedded host's workspace separately from the selected project,
  // even when TMPDIR is under the repository used to run these tests.
  hostWorkspace = join(sessionCwd, 'host-workspace');
  mkdirSync(hostWorkspace);
  resetWorkspaceIsolation();
  initializeWorkspaceIsolation({ directory: hostWorkspace });
});

afterAll(() => {
  rmSync(sessionCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  resetTextEditorInstance();
  resetWorkspaceIsolation();
  ConfirmationService.getInstance().setSessionFlag('fileOperations', false);
});

// Nom témoin unique : le dépôt a désormais un index.html à sa racine (GitHub Pages),
// un nom générique ferait échouer l'assertion « pas créé dans process.cwd() » à tort.
const PROBE = `meteo-cristal-${process.pid}.html`;

describe('registry file tools honor context.cwd for relative paths', () => {
  it('create_file writes a relative path into the session cwd, not process.cwd()', async () => {
    const tool = new CreateFileTool();
    const result = await tool.execute(
      { path: PROBE, content: '<h1>Météo Cristal</h1>' },
      { cwd: sessionCwd }
    );
    expect(result.success).toBe(true);
    expect(existsSync(join(sessionCwd, PROBE))).toBe(true);
    expect(existsSync(join(process.cwd(), PROBE))).toBe(false);
  });

  it('str_replace_editor edits the file in the session cwd', async () => {
    // This case must exercise editing even if creation was refused above.
    writeFileSync(join(sessionCwd, PROBE), '<h1>Météo Cristal</h1>');
    const tool = new StrReplaceEditorTool();
    const result = await tool.execute(
      { path: PROBE, old_str: 'Météo Cristal', new_str: 'Météo Cristal v2' },
      { cwd: sessionCwd }
    );
    expect(result.success).toBe(true);
    expect(readFileSync(join(sessionCwd, PROBE), 'utf8')).toContain('Météo Cristal v2');
  });

  it('view_file reads through the session cwd', async () => {
    // Reading a shared temp file remains allowed by F5, independently of edits.
    writeFileSync(join(sessionCwd, PROBE), '<h1>Météo Cristal v2</h1>');
    const tool = new ViewFileTool();
    const result = await tool.execute({ path: PROBE }, { cwd: sessionCwd });
    expect(result.success).toBe(true);
    expect(result.output).toContain('Météo Cristal v2');
  });

  it('absolute paths and missing context obey the declared workspace', async () => {
    const absolute = join(sessionCwd, 'abs.txt');
    const tool = new CreateFileTool();
    const withContext = await tool.execute({ path: absolute, content: 'abs' }, { cwd: '/nonexistent-base' });
    expect(withContext.success).toBe(false);
    expect(withContext.error).toMatch(/read-only|outside workspace/i);
    expect(existsSync(absolute)).toBe(false);

    // An absent context no longer grants writes throughout shared temp dirs.
    const legacy = await tool.execute({ path: join(sessionCwd, 'legacy.txt'), content: 'ok' });
    expect(legacy.success).toBe(false);
    expect(legacy.error).toMatch(/read-only|outside workspace/i);
    expect(existsSync(join(sessionCwd, 'legacy.txt'))).toBe(false);

    const inside = await tool.execute({ path: join(hostWorkspace, 'legacy.txt'), content: 'ok' });
    expect(inside.success, inside.error).toBe(true);
    expect(readFileSync(join(hostWorkspace, 'legacy.txt'), 'utf8')).toBe('ok');
  });
});
