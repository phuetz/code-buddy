/** Explicit read-only field probe, never part of automatic Vitest discovery.
 * Usage: node --import tsx tests/daemon/campaign/real-import-proof.ts <Partage> <QA> <evidence.json>
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { importHistorical, exportHistorical } from '../../../src/daemon/campaign/historical.js';
import { CampaignStore } from '../../../src/daemon/campaign/store.js';
import { bytesDigest, digest } from '../../../src/daemon/campaign/schema.js';
import { source } from './fixtures.js';

const [shared, qa, output] = process.argv.slice(2);
if (!shared || !qa || !output) throw new Error('Expected Partage, QA directory, evidence file');
const selected: string[] = [];
for (const date of ['20261024', '20261025']) {
  const names = fs.readdirSync(shared).filter(n => n.startsWith(`${date}-`)
    && fs.existsSync(path.join(shared, n, 'FILE.json')) && fs.existsSync(path.join(shared, n, 'TERMINE.json'))).sort().slice(0, 10);
  assert.equal(names.length, 10, `ten finished historical queues required for ${date}`);
  selected.push(...names);
}
fs.mkdirSync(qa, { recursive: true });
const scratch = fs.mkdtempSync(path.join(path.resolve(qa), 'real-import-'));
const states: Record<string, number> = {};
const attempts: Record<string, number> = {};
const records = [];
try {
  for (const [index, name] of selected.entries()) {
    const original = path.join(shared, name);
    const listBefore = fs.readdirSync(original).sort();
    const c = importHistorical(original, source);
    const before = c.legacy!.files.map(f => ({ path: f.path, sha256: f.sha256, mtimeMs: fs.statSync(path.join(original, f.path)).mtimeMs }));
    const store = new CampaignStore(path.join(scratch, `store-${index}`));
    store.admit(c, `import:${c.manifestHash}`);
    store.admit(c, `import:${c.manifestHash}`);
    const recovered = new CampaignStore(store.root).get()!;
    assert.equal(digest(recovered), digest(c));
    const exported = path.join(scratch, `export-${index}`);
    exportHistorical(recovered, exported);
    for (const f of c.legacy!.files) assert.equal(bytesDigest(fs.readFileSync(path.join(exported, f.path))), f.sha256);
    const reread = importHistorical(original, source);
    const after = reread.legacy!.files.map(f => ({ path: f.path, sha256: f.sha256, mtimeMs: fs.statSync(path.join(original, f.path)).mtimeMs }));
    assert.deepEqual(after, before, `historical input changed during observation: ${name}`);
    assert.deepEqual(fs.readdirSync(original).sort(), listBefore);
    for (const l of recovered.lots) {
      states[l.state] = (states[l.state] ?? 0) + 1;
      assert.equal(l.verdict, 'unknown');
      for (const a of l.attempts) attempts[a.termination] = (attempts[a.termination] ?? 0) + 1;
    }
    records.push({ directory: name, manifestHash: c.manifestHash, states: c.lots.map(l => ({ lotId: l.manifest.lotId, state: l.state, verdict: l.verdict })), inputs: before, sourceUnchanged: true, exportBytesIdentical: true, replayIdentical: true });
  }
  const evidence = { at: new Date().toISOString(), sourceRevision: source.revision, historicalQueues: records.length, stageLots: Object.values(states).reduce((a, b) => a + b, 0), states, attempts, sourceUnchanged: true, exportBytesIdentical: true, records };
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`REAL_IMPORT_PROOF ${JSON.stringify({ historicalQueues: evidence.historicalQueues, stageLots: evidence.stageLots, states, attempts, sourceUnchanged: true, exportBytesIdentical: true, replayIdentical: true })}`);
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }
