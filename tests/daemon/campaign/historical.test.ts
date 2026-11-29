import fs from 'node:fs';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importHistorical, exportHistorical } from '../../../src/daemon/campaign/historical.js';
import { CampaignStore } from '../../../src/daemon/campaign/store.js';
import { bytesDigest, parseCampaign } from '../../../src/daemon/campaign/schema.js';
import { source, fixture } from './fixtures.js';

let root: string;
let historical: string;
function write(file: string, value: unknown): void {
  const target = path.join(historical, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
}
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-historical-'));
  historical = path.join(root, '20261024-fixture');
  write('FILE.json', [[{ name: 'auteur', agent: 'sol', cwd: root, seconds: 30, retries: 1, report: 'auteur/RAPPORT.md', unknownFutureField: [1, 2] }], [{ name: 'revue', agent: 'grok', cwd: root }]]);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

// Pure import/export checks are portable; CampaignStore operations require Linux flock.
describe('read-only historical compatibility', () => {
  it('exports native manifests to the old JSON envelopes without claiming execution or quality acceptance', () => {
    const c = fixture();
    const target = path.join(root, 'native-export');
    exportHistorical(c, target);
    const queue = JSON.parse(fs.readFileSync(path.join(target, 'FILE.json'), 'utf8'));
    expect(queue[0][0]).toMatchObject({ name: 'lot', codebuddy_manifest_hash: c.lots[0]!.manifestHash, network: false });
    expect(importHistorical(target, source).lots[0]).toMatchObject({ state: 'queued', verdict: 'unknown' });
    expect(fs.existsSync(path.join(target, 'TERMINE.json'))).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('imports nested stage states without trusting TERMINE or inventing a model family/verdict', () => {
    write('auteur/etat.json', { status: 'reported-awaiting-pilot-review', point_sur: source.revision, attempts: [{ started: 1, ended: 2, exit_code: 0 }] });
    write('revue/etat.json', { status: 'running', attempts: [{ started: 1 }] });
    write('TERMINE.json', { status: 'queue-ended-awaiting-pilot-review', automatic_merge: false });
    write('REPRISES.json', { auteur: { status: 'launch-failed', child: 'reprise-1', extra: 12 } });
    const c = importHistorical(historical, source);
    expect(c.lots.map(l => l.state)).toEqual(['awaiting_review', 'interrupted']);
    expect(c.lots.every(l => l.verdict === 'unknown')).toBe(true);
    expect(c.lots[0]?.manifest.sourceRevision.revision).toBe(source.revision);
    expect(c.lots[1]?.manifest.sourceRevision).toMatchObject({ revision: null, origin: 'unknown' });
    expect(c.lots[0]?.attempts[0]).toMatchObject({ termination: 'completed', verdict: 'unknown', identity: { modelFamily: 'unknown' }, deadlineAt: 31_000, costUsd: null });
    const store = new CampaignStore(path.join(root, 'destination'));
    store.admit(c, 'import');
    expect(() => store.acquire('auteur', 0, 1000, 'claim')).toThrow('CAMPAIGN_OBSERVATION_ONLY');
  });
  it('preserves missing states, infrastructure failures, quota and unknown statuses explicitly', () => {
    expect(importHistorical(historical, source).lots.map(l => l.state)).toEqual(['queued', 'queued']);
    write('auteur/etat.json', { status: 'needs-attention', attempts: [{ started: 1, ended: 2, exit_code: 3, quota_429: true }] });
    write('revue/etat.json', { status: 'blocked-by-upstream' });
    const c = importHistorical(historical, source);
    expect(c.lots.map(l => l.state)).toEqual(['failed', 'blocked']);
    expect(c.lots[0]?.attempts[0]).toMatchObject({ termination: 'quota', verdict: 'unknown' });
  });
  it('exports the exact legacy bytes and leaves the source bytes, mtimes and file list unchanged', () => {
    write('etat.json', { status: 'reported-awaiting-pilot-review', extra: 'root compatibility' });
    write('TERMINE.json', { status: 'queue-ended-awaiting-pilot-review' });
    write('REPRISES.json', { auteur: { child: 'reprise-1' } });
    const c = importHistorical(historical, source);
    const before = c.legacy!.files.map(f => [f.path, bytesDigest(fs.readFileSync(path.join(historical, f.path))), fs.statSync(path.join(historical, f.path)).mtimeMs]);
    const exported = path.join(root, 'exported');
    exportHistorical(c, exported);
    for (const file of c.legacy!.files) expect(fs.readFileSync(path.join(exported, file.path), 'utf8')).toBe(file.content);
    const after = importHistorical(historical, source).legacy!.files.map(f => [f.path, bytesDigest(fs.readFileSync(path.join(historical, f.path))), fs.statSync(path.join(historical, f.path)).mtimeMs]);
    expect(after).toEqual(before);
    expect(importHistorical(exported, source).lots.map(l => l.state)).toEqual(c.lots.map(l => l.state));
    expect(() => exportHistorical(c, exported)).toThrow();
    expect(() => exportHistorical(c, historical)).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
    expect(() => exportHistorical(c, path.join(historical, 'export'))).toThrow('CAMPAIGN_EXPORT_OVER_SOURCE');
    expect(() => new CampaignStore(path.join(historical, 'store')).admit(c, 'import')).toThrow('CAMPAIGN_STORE_OVER_SOURCE');
    expect(fs.existsSync(path.join(historical, 'store'))).toBe(false);
  });
  it.skipIf(process.platform !== 'linux')('guards historical ancestors and aliases for every store entry point before any write', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(historical, alias, 'dir');
    const dangling = path.join(root, 'dangling');
    fs.symlinkSync(path.join(historical, 'missing'), dangling, 'dir');
    for (const directory of [historical, alias, dangling, path.join(historical, 'nested'), path.join(alias, 'nested')]) {
      const store = new CampaignStore(directory);
      expect(() => store.get()).toThrow('CAMPAIGN_STORE_OVER_SOURCE');
      expect(() => store.admit(fixture(), 'admit')).toThrow('CAMPAIGN_STORE_OVER_SOURCE');
      expect(() => store.acquire('lot', 0, 1000, 'claim')).toThrow('CAMPAIGN_STORE_OVER_SOURCE');
      expect(() => store.recover('lot', 0, 'cancelled', 1000, 'recover')).toThrow('CAMPAIGN_STORE_OVER_SOURCE');
    }
    expect(fs.readdirSync(historical)).toEqual(['FILE.json']);
  });
  it('refuses malformed state files rather than rewriting/recovering them at source', () => {
    write('auteur/etat.json', 'not an object');
    expect(() => importHistorical(historical, source)).toThrow();
    fs.writeFileSync(path.join(historical, 'auteur/etat.json'), '{');
    expect(() => importHistorical(historical, source)).toThrow();
    expect(fs.readFileSync(path.join(historical, 'auteur/etat.json'), 'utf8')).toBe('{');
  });
  it('rejects path traversal and symlink escapes', () => {
    write('FILE.json', [[{ name: '../escape', agent: 'sol', cwd: root }]]);
    expect(() => importHistorical(historical, source)).toThrow();
    write('FILE.json', [[{ name: 'auteur', agent: 'sol', cwd: root }]]);
    fs.mkdirSync(path.join(historical, 'auteur'));
    fs.writeFileSync(path.join(root, 'outside.json'), '{}');
    fs.symlinkSync(path.join(root, 'outside.json'), path.join(historical, 'auteur/etat.json'));
    expect(() => importHistorical(historical, source)).toThrow('CAMPAIGN_HISTORICAL_UNSAFE_PATH');
  });
  it('hashes provenance as well as the original bytes and preserves duplicate-name errors', () => {
    const c = importHistorical(historical, source);
    c.legacy!.files[0]!.content += ' ';
    expect(() => parseCampaign(c)).toThrow('CAMPAIGN_MANIFEST_MISMATCH');
    write('FILE.json', [[{ name: 'auteur', agent: 'sol', cwd: root }, { name: 'auteur', agent: 'sol', cwd: root }]]);
    expect(() => importHistorical(historical, source)).toThrow('CAMPAIGN_MANIFEST_MISMATCH');
  });
});
