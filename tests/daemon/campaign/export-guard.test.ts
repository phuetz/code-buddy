import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportHistorical, importHistorical } from '../../../src/daemon/campaign/historical.js';
import { fixture, source } from './fixtures.js';

let root: string;
let shared: string;
let sourceA: string;
let sourceB: string;
function tree(directory: string): unknown {
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    return [name, fs.lstatSync(file).isDirectory() ? tree(file) : fs.readFileSync(file, 'utf8')];
  });
}
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-export-guard-'));
  vi.stubEnv('HOME', path.join(root, 'home'));
  shared = path.join(os.homedir(), 'Videos', 'Partage');
  sourceA = path.join(root, 'A');
  sourceB = path.join(root, 'B');
  for (const directory of [sourceA, sourceB]) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'FILE.json'), JSON.stringify([[{ name: 'author', agent: 'sol', cwd: root }]]));
  }
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

describe('C-03 exports never write into historical roots', () => {
  it.each(['native', 'historical-A'] as const)('%s cannot export inside historical B, even via an alias', kind => {
    const campaign = kind === 'native' ? fixture() : importHistorical(sourceA, source);
    const alias = path.join(root, 'alias-B');
    fs.symlinkSync(sourceB, alias, 'dir');
    const before = tree(sourceB);
    for (const destination of [path.join(sourceB, 'export'), path.join(alias, 'export')]) {
      expect(() => exportHistorical(campaign, destination)).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
      expect(fs.existsSync(destination)).toBe(false);
      expect(tree(sourceB)).toEqual(before);
    }
  });
  it.each(['native', 'historical-A'] as const)('%s protects known B after removal of its markers', kind => {
    const campaign = kind === 'native' ? fixture() : importHistorical(sourceA, source);
    const known = importHistorical(sourceB, source);
    fs.unlinkSync(path.join(sourceB, 'FILE.json'));
    const destination = path.join(sourceB, 'export');
    expect(() => exportHistorical(campaign, destination, [known])).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
    expect(fs.readdirSync(sourceB)).toEqual([]);
  });
  it('rejects dangling aliases into a historical lot before any write', () => {
    const alias = path.join(root, 'dangling');
    fs.symlinkSync(path.join(sourceB, 'missing'), alias, 'dir');
    expect(() => exportHistorical(fixture(), path.join(alias, 'export'))).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
    expect(fs.readdirSync(sourceB)).toEqual(['FILE.json']);
  });
  it('still refuses a symlink destination outside historical trees', () => {
    const alias = path.join(root, 'safe-alias');
    const target = path.join(root, 'not-created');
    fs.symlinkSync(target, alias, 'dir');
    expect(() => exportHistorical(fixture(), alias)).toThrow('CAMPAIGN_EXPORT_UNSAFE_PATH');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.lstatSync(alias).isSymbolicLink()).toBe(true);
  });
  it('protects every historical marker and missing descendants before creating files', () => {
    for (const marker of ['FILE.json', 'etat.json', 'TERMINE.json', 'REPRISES.json']) {
      const historical = path.join(root, marker);
      fs.mkdirSync(historical);
      fs.writeFileSync(path.join(historical, marker), '{}');
      expect(() => exportHistorical(fixture(), path.join(historical, 'missing', 'export'))).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
      expect(fs.readdirSync(historical)).toEqual([marker]);
    }
  });
  it('protects Partage lots even if their marker files are missing', () => {
    const historical = path.join(shared, 'lot-B');
    fs.mkdirSync(historical, { recursive: true });
    expect(() => exportHistorical(fixture(), path.join(historical, 'export'))).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
    expect(fs.readdirSync(historical)).toEqual([]);
  });
});
