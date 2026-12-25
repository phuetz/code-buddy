/** Reprise 2 — budget du motif exec sur un gros paquet (relecture du 28/10/2026 :
 * 50 000 appels RegExp.exec prenaient 27 s avec le masquage par plages).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { scanSkillFirewall } from '../../src/security/skill-scanner.js';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'fw-exec-budget-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

it('analyse 50 000 appels exec en temps linéaire et garde le signal', () => {
  const file = path.join(root, 'bundle.js');
  const lines = Array.from({ length: 50_000 }, (_, i) => `const m${i} = /a${i}/g.exec(x${i});`);
  fs.writeFileSync(file, lines.join('\n'));
  const started = performance.now();
  const report = scanSkillFirewall(file);
  const elapsed = performance.now() - started;
  expect(report.findings.some(f => f.pattern === 'exec')).toBe(true);
  expect(report.quarantineRequired).toBe(true);
  expect(elapsed).toBeLessThan(3_000);
}, 120_000);
