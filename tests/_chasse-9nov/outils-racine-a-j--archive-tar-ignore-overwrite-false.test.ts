import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import { ArchiveTool } from '../../src/tools/archive-tool.js';

// Chasse 2026-11-09 : extract({ overwrite: false }) doit conserver un fichier
// existant, en TAR comme en ZIP.
let dir: string;
let cwd: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-overwrite-'));
  cwd = process.cwd();
  process.chdir(dir);
  initializeWorkspaceIsolation({ directory: dir });
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.txt'), 'NEW\n');
  fs.writeFileSync(path.join(dir, 'src', 'new.txt'), 'ADDED');
  execFileSync('tar', ['cf', path.join(dir, 'pack.tar'), '-C', path.join(dir, 'src'), 'a.txt', 'new.txt'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const zip = new AdmZip();
  zip.addFile('a.txt', Buffer.from('NEW\n'));
  zip.writeZip(path.join(dir, 'pack.zip'));
  fs.mkdirSync(path.join(dir, 'out'));
  fs.writeFileSync(path.join(dir, 'out', 'a.txt'), 'OLD-USER-DATA\n');
});
afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('archive extract overwrite:false', () => {
  it('ZIP (témoin) : conserve le fichier existant', async () => {
    await new ArchiveTool().extract('pack.zip', { outputDir: 'out', overwrite: false });
    expect(fs.readFileSync(path.join(dir, 'out', 'a.txt'), 'utf8')).toBe('OLD-USER-DATA\n');
  });

  it('TAR : conserve le fichier existant', async () => {
    const result = await new ArchiveTool().extract('pack.tar', { outputDir: 'out', overwrite: false });
    expect(fs.readFileSync(path.join(dir, 'out', 'a.txt'), 'utf8'), JSON.stringify(result)).toBe('OLD-USER-DATA\n');
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'out', 'new.txt'), 'utf8')).toBe('ADDED');
  });
});
