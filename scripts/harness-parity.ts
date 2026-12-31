/** Read-only comparison against the installed Python reference. Run with node --import tsx. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HarnessRegistry } from '../src/fleet/harness/registry.js';
import { requireHarness } from '../src/fleet/harness/family.js';
requireHarness();
const [root, reference, countArgument = '20'] = process.argv.slice(2);
if (!root || !reference) throw new Error('Usage: harness-parity.ts <partage> <reference-python> [nombre>=20|all]');
const count = countArgument === 'all' ? Infinity : Number(countArgument);
if (count !== Infinity && (!Number.isInteger(count) || count < 20)) throw new Error('Au moins 20 lots requis');
const registry = new HarnessRegistry(root);
const candidates: string[] = [];
for (const entry of (await fs.readdir(root, { withFileTypes: true })).sort((a, b) => b.name.localeCompare(a.name))) {
  if (!entry.isDirectory() || !/^20\d{6}-/.test(entry.name)) continue;
  try {
    await fs.access(path.join(root, entry.name, 'TERMINE.json'));
    await fs.access(path.join(root, entry.name, 'FILE.json'));
    candidates.push(entry.name);
  } catch { /* Not a completed lot. */ }
  if (candidates.length === count) break;
}
if (candidates.length < (count === Infinity ? 20 : count)) throw new Error(`Seulement ${candidates.length} lots terminés`);
// Only lots.charger and verdicts.fichier are invoked: no launcher, services or writes.
const oracle = String.raw`
import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
import lots,verdicts
root=Path(sys.argv[2]); result=[]
for name in json.loads(sys.argv[3]):
 try:
  directory=root/name
  stages=[]
  for lane in lots.charger(directory):
   for stage in lane:
    state=directory/stage['name']/'etat.json'
    status=json.loads(state.read_text())['status'] if state.exists() else 'waiting'
    stages.append(dict(name=stage['name'],status=status,verdict=verdicts.fichier(lots.rapport(directory,stage))))
  result.append(dict(lot=name,status=json.loads((directory/'TERMINE.json').read_text())['status'],stages=stages))
 except Exception as error:
  result.append(dict(lot=name,error=type(error).__name__+': '+str(error)))
print(json.dumps(result,ensure_ascii=False))
`;
const { stdout } = await promisify(execFile)('python3', ['-B', '-c', oracle, reference, root, JSON.stringify(candidates)], {
  encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30000,
});
const python: unknown[] = JSON.parse(stdout);
const results = [];
for (const [index, lot] of candidates.entries()) {
  let ts: unknown;
  try { ts = await registry.show(lot); } catch (error) { ts = { lot, error: (error as Error).message }; }
  const py = python[index];
  const agrees = JSON.stringify(ts) === JSON.stringify(py);
  results.push({ lot, agrees, ts, python: py });
}
const agreed = results.filter(r => r.agrees).length;
console.log(JSON.stringify({ total: results.length, agreed, agreementRate: agreed / results.length,
  scope: 'Statuts persistés et verdicts ; aucune parité des lancements ou reprises revendiquée',
  discrepancies: results.filter(r => !r.agrees), results }, null, 2));
if (agreed !== results.length) process.exitCode = 1;
