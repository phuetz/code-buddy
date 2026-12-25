import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { trackedSecretShellRefusal } from '../../src/security/tracked-secret-shell.js';
import { getWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { ExecuteCodeTool } from '../../src/tools/registry/execute-code-tools.js';
import { GitTool } from '../../src/tools/git-tool.js';
import { InteractiveBashTool } from '../../src/tools/interactive-bash.js';

let repo: string;
let file: string;
function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + path.join(repo, 'no-hooks'), ...args],
  { cwd: repo, stdio: 'ignore' });
}
beforeEach(() => {
  const qa = path.resolve('_qa');
  fs.mkdirSync(qa, { recursive: true });
  repo = fs.mkdtempSync(path.join(qa, 'admission-'));
  git('init', '-q');
  file = path.join(repo, 'credentials.json');
  fs.writeFileSync(file, '{"fixture":"FACTICE"}\n');
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(repo, { recursive: true, force: true });
});

it('uses the actual index in an unborn repo and the active session when the requested cwd changes', async () => {
  git('add', '--', 'credentials.json');
  vi.stubEnv('GIT_INDEX_FILE', path.join(repo, 'unrelated-index'));
  vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', 'true');
  const guard = await getWorkspaceIsolation().withWorkspaceRootAsync(repo, () => trackedSecretShellRefusal(process.cwd()));
  expect(guard).toContain('TRACKED_SECRET:');
});

it('keeps the old HEAD name protected after a staged rename, with hard and symbolic aliases present', async () => {
  git('add', '--', 'credentials.json');
  git('commit', '-qm', 'Fixture');
  const alias = path.join(repo, 'alias.txt');
  fs.linkSync(file, alias);
  expect(fs.statSync(alias).ino).toBe(fs.statSync(file).ino);
  if (process.platform !== 'win32') {
    const symbolic = path.join(repo, 'symbolic');
    fs.symlinkSync('credentials.json', symbolic);
    expect(fs.realpathSync(symbolic)).toBe(fs.realpathSync(file));
  }
  git('mv', '--', 'credentials.json', 'ordinary.txt');
  expect(await trackedSecretShellRefusal(repo)).toContain('TRACKED_SECRET:');
  await expect(new GitTool(repo).getDiff()).rejects.toThrow('TRACKED_SECRET:');
});

it('refuses a corrupt index without forwarding Git diagnostics', async () => {
  fs.writeFileSync(path.join(repo, '.git', 'index'), 'invalid fixture index');
  expect(await trackedSecretShellRefusal(repo)).toMatch(/^GIT_INVENTORY_UNVERIFIED:/);
});

it('admits a tracked template and refreshes the decision after a new name is staged', async () => {
  fs.writeFileSync(path.join(repo, '.env.example'), 'DEMO=\n');
  git('add', '-f', '--', '.env.example');
  expect(await trackedSecretShellRefusal(repo)).toBeUndefined();
  git('add', '--', 'credentials.json');
  const result = await new ExecuteCodeTool({ rootDir: repo }).execute({ code: 'echo public', language: 'shell' });
  expect(result).toMatchObject({ success: false, error: expect.stringContaining('TRACKED_SECRET:') });
  const pty = new InteractiveBashTool();
  try {
    expect(await pty.executeWithToolResult('echo public', { cwd: repo })).toMatchObject({
      success: false, error: expect.stringContaining('TRACKED_SECRET:'),
    });
  } finally { pty.dispose(); }
});

it('returns the admission error through MCP without creating the public marker', async () => {
  git('add', '--', 'credentials.json');
  const { CodeBuddyMCPServer } = await import('../../src/mcp/mcp-server.js');
  const server = new CodeBuddyMCPServer({ workingDirectory: repo, allowWrite: true, tools: 'bash' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'fixture', version: '1' });
  try {
    await server.connect(remote);
    await client.connect(local);
    const result = await client.callTool({ name: 'bash', arguments: { command: 'echo public > public-marker.txt' } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('TRACKED_SECRET:') }]);
    expect(fs.existsSync(path.join(repo, 'public-marker.txt'))).toBe(false);
  } finally {
    await client.close();
    await server.stop();
  }
}, 120_000);
