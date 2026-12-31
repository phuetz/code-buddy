import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { execFileSync } from 'node:child_process';
import { ArchiveAgent } from '../../src/agent/specialized/archive-agent.js';
import { ExcelAgent } from '../../src/agent/specialized/excel-agent.js';
import { DataAnalysisAgent } from '../../src/agent/specialized/data-analysis-agent.js';
let root: string; let cwd: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-boundary-')); fs.mkdirSync(path.join(root, 'ws')); fs.writeFileSync(path.join(root, 'outside.csv'), 'value\n42\n');
  cwd = process.cwd(); process.chdir(path.join(root, 'ws')); vi.stubEnv('HOME', process.cwd()); vi.stubEnv('USERPROFILE', process.cwd());
  fs.mkdirSync('.codebuddy'); fs.writeFileSync('.codebuddy/codex-auth.json', '{"token":"SYNTHETIC"}'); fs.writeFileSync('safe.txt', 'safe');
});
afterEach(() => { vi.unstubAllEnvs(); process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
it('ArchiveAgent refuses the exact secret-exfiltration PoC', async () => {
  const result = await new ArchiveAgent().execute({ action: 'create', inputFiles: ['.codebuddy/codex-auth.json'], outputFile: 'agent_exfil.zip' });
  expect(fs.existsSync('agent_exfil.zip')).toBe(false); expect(result.success).toBe(false);
});
for (const name of ['.git/hooks/post-checkout', '.codebuddy/settings.json', 'alias\\post-checkout']) {
  it(`ArchiveAgent refuses ZIP extraction of ${name}`, async () => {
    const zip = new JSZip(); zip.file(name, 'HOOK', { createFolders: false }); fs.writeFileSync('input.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    const result = await new ArchiveAgent().execute({ action: 'extract', inputFiles: ['input.zip'], params: { outputDir: process.cwd(), overwrite: true } });
    expect(fs.existsSync(name)).toBe(false); expect(result.success).toBe(false);
  });
}
it('ArchiveAgent refuses an ordinary source outside the workspace', async () => {
  const result = await new ArchiveAgent().execute({ action: 'create', inputFiles: [path.join(root, 'outside.csv')], outputFile: 'leak.zip' });
  expect(fs.existsSync('leak.zip')).toBe(false); expect(result.success).toBe(false);
});
it.skipIf(!canCreateSymlink('dir'))('ArchiveAgent refuses symbolic links from TAR metadata', async () => {
  fs.symlinkSync(root, 'escape', 'dir'); execFileSync('tar', ['cf', 'input.tar', 'escape']); fs.unlinkSync('escape');
  const result = await new ArchiveAgent().execute({ action: 'extract', inputFiles: ['input.tar'], params: { outputDir: path.resolve('out') } });
  expect(result.success).toBe(false); expect(fs.existsSync('out/escape')).toBe(false);
});
for (const Agent of [ExcelAgent, DataAnalysisAgent]) {
  for (const source of ['outside', 'credential']) {
    it(`${Agent.name} refuses ${source} input`, async () => {
      fs.mkdirSync('.ssh'); fs.writeFileSync('.ssh/values.csv', 'value\n42\n');
      const file = source === 'outside' ? path.join(root, 'outside.csv') : '.ssh/values.csv';
      const result = await new Agent().execute({ action: Agent === ExcelAgent ? 'read' : 'describe', inputFiles: [file] });
      expect(result.success).toBe(false);
    });
  }
}
for (const outputFile of ['.git/hooks/probe.csv', '../export.csv']) {
  it(`ExcelAgent refuses writing ${outputFile}`, async () => {
    fs.mkdirSync('.git/hooks', { recursive: true });
    const result = await new ExcelAgent().execute({ action: 'write', outputFile, data: [['value'], [42]] });
    expect(fs.existsSync(outputFile)).toBe(false); expect(result.success).toBe(false);
  });
}
it('DataAnalysisAgent guards the second join input even with in-memory left data', async () => {
  const result = await new DataAnalysisAgent().execute({ action: 'join', data: [{ value: 42 }], inputFiles: ['safe.txt', path.join(root, 'outside.csv')], params: { leftKey: 'value', rightKey: 'value' } });
  expect(result.success).toBe(false);
});
it('all three agents still handle ordinary workspace data', async () => {
  const archive = new ArchiveAgent(); expect((await archive.execute({ action: 'create', inputFiles: ['safe.txt'], outputFile: 'normal.zip' })).success).toBe(true);
  expect((await archive.execute({ action: 'extract', inputFiles: ['normal.zip'], params: { outputDir: path.resolve('out') } })).success).toBe(true); expect(fs.readFileSync('out/safe.txt', 'utf8')).toBe('safe');
  const excel = new ExcelAgent(); expect((await excel.execute({ action: 'write', outputFile: 'data.csv', data: [['value'], [42]] })).success).toBe(true);
  expect((await excel.execute({ action: 'read', inputFiles: ['data.csv'] })).success).toBe(true);
  expect((await new DataAnalysisAgent().execute({ action: 'describe', inputFiles: ['data.csv'] })).success).toBe(true);
});
