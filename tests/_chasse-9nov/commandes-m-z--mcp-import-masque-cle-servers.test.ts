/**
 * Chasse aux bugs du 2026-11-09 — zone commandes-m-z.
 *
 * `buddy mcp import` annonce « existing entries are preserved ». Un
 * `.codebuddy/mcp.json` qui déclare ses serveurs sous la clé `servers`
 * (lue par le chargeur : `mcpServers || servers`) doit garder ces serveurs
 * chargés après l'import d'un nouveau serveur.
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importMCPFile } from '../../src/commands/mcp-import.js';
import { loadMCPConfig, loadMCPConfigReadOnly } from '../../src/mcp/config.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';
import { removeTestDir } from '../helpers/tmp.js';

trustProjectFixtures();

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await removeTestDir(dir);
});

function projectWithServersKey(): { projectDir: string; target: string; input: string } {
  const projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-mcp-import-')));
  directories.push(projectDir);
  const target = path.join(projectDir, '.codebuddy', 'mcp.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({
    servers: { existing: { name: 'existing', enabled: true, transport: { type: 'stdio', command: 'node', args: ['existing.js'] } } },
  }));
  const input = path.join(projectDir, 'hermes.yaml');
  fs.writeFileSync(input, 'mcp_servers:\n  newone:\n    command: node\n    args: [newone.js]\n');
  return { projectDir, target, input };
}

describe('mcp import keeps servers declared under the `servers` key', () => {
  it('the runtime loader still sees the pre-existing server after the import', () => {
    const { projectDir, target, input } = projectWithServersKey();
    const result = importMCPFile(input, 'hermes', { output: target });
    expect(result.written).toBe(true);

    const runtime = loadMCPConfig({ cwd: projectDir, includeDisabled: true }).servers.map((s) => s.name).sort();
    expect(runtime).toEqual(['existing', 'newone']);

    const readOnly = loadMCPConfigReadOnly({ cwd: projectDir, includeDisabled: true }).servers.map((s) => s.name).sort();
    expect(readOnly).toEqual(['existing', 'newone']);
  });
});
