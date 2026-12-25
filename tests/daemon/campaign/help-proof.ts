/** Compare the real registration at the pinned base without writing a source copy. */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { registerFleetAutonomyCommands } from '../../../src/commands/cli/native-engine-commands.js';

delete process.env.CODEBUDDY_AUTONOMY_CAMPAIGN;
const relative = 'src/commands/cli/native-engine-commands.ts';
const reference = execFileSync('git', ['show', `c1c1ddde3e:${relative}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const baseUrl = new URL(`../../../${relative}`, import.meta.url);
const code = ts.transpileModule(reference, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  .replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_all, prefix: string, specifier: string, suffix: string) => `${prefix}${new URL(specifier, baseUrl).href}${suffix}`);
const baseline = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
function capture(register: (p: Command) => void) {
  const p = new Command(); register(p);
  const tree = (c: Command): unknown => ({ name: c.name(), aliases: c.aliases(), help: c.helpInformation(), children: c.commands.map(tree) });
  return JSON.stringify(tree(p));
}
const oldBytes = capture(baseline.registerFleetAutonomyCommands);
const newBytes = capture(registerFleetAutonomyCommands);
assert.equal(newBytes, oldBytes);
console.log(`BYTE_IDENTICAL_PROOF ${JSON.stringify({ base: 'c1c1ddde3e', flag: 'absent', registrationSource: fileURLToPath(baseUrl), helpAndCommandTreeBytes: Buffer.byteLength(newBytes), identical: true })}`);
