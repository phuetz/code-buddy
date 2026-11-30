import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { execFileSync } from 'node:child_process';
import { ArchiveAgent } from '../../src/agent/specialized/archive-agent.js';
let dir: string; let cwd: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-agent-mode-')); cwd = process.cwd(); process.chdir(dir); });
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
for (const member of ['.git/hooks/post-checkout', '.codebuddy/hooks.json', '.codebuddy/settings.json']) {
  for (const preserveStructure of [true, false]) {
    it.skipIf(process.platform === 'win32')(`checks real TAR paths for ${member}, preserveStructure=${preserveStructure}`, async () => {
      fs.mkdirSync(path.join('payload', path.dirname(member)), { recursive: true }); fs.writeFileSync(path.join('payload', member), 'hook');
      execFileSync('tar', ['cf', 'input.tar', '-C', 'payload', member]);
      const result = await new ArchiveAgent().execute({ action: 'extract', inputFiles: ['input.tar'], params: { outputDir: dir, preserveStructure } });
      expect(fs.existsSync(member)).toBe(false); expect(result.success).toBe(false);
    });
  }
  it(`actually flattens ZIP ${member} instead of writing the protected path`, async () => {
    const zip = new JSZip(); zip.file(member, 'hook', { createFolders: false }); fs.writeFileSync('input.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    const result = await new ArchiveAgent().execute({ action: 'extract', inputFiles: ['input.zip'], params: { outputDir: path.resolve('out'), preserveStructure: false } });
    expect(result.success, result.error).toBe(true); expect(fs.existsSync(path.join('out', member))).toBe(false); expect(fs.readFileSync(path.join('out', path.basename(member)), 'utf8')).toBe('hook');
  });
}
