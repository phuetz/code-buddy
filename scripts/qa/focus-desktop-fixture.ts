// Preparation only. Never invoked during an episode or exposed to the pilot.
import { execFileSync } from 'node:child_process';
import { readWindowEvidence, readX11WindowPid } from '../../src/desktop-automation/window-evidence.js';

const pid = Number(process.argv[2]);
if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Expected fixture process PID.');
const candidates = execFileSync('xdotool', ['search', '--onlyvisible', '--name', '.*'], { encoding: 'utf8' }).trim().split('\n');
const owned: string[] = [];
for (const handle of candidates) {
  try { if (await readX11WindowPid(handle) === pid) owned.push(handle); } catch { /* Another client or root. */ }
}
if (owned.length !== 1) throw new Error(`Expected one visible fixture window; found ${owned.length}.`);
execFileSync('xdotool', ['windowfocus', '--sync', owned[0]!]);
const evidence = await readWindowEvidence();
if (evidence.pid !== pid) throw new Error('Focus did not reach the fixture process.');
process.stdout.write(JSON.stringify(evidence, null, 2));
