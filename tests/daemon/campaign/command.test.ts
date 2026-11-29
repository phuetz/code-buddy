import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { repoScratchRoot } from '../../helpers/tmp.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerFleetAutonomyCommands } from '../../../src/commands/cli/native-engine-commands.js';
import { source } from './fixtures.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'campaign-command-'));
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
function program() {
  const p = new Command().exitOverride();
  registerFleetAutonomyCommands(p);
  return p;
}
it('keeps the help bytes and command graph identical when the flag is absent or false', () => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', '');
  const off = program();
  const fleet = off.commands.find(c => c.name() === 'autonomy')!;
  const help = fleet.helpInformation();
  expect(fleet.commands.map(c => c.name())).not.toContain('campaign');
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'false');
  expect(program().commands[0]!.helpInformation()).toBe(help);
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  const enabled = program().commands[0]!;
  expect(enabled.commands.find(c => c.name() === 'campaign')?.commands.map(c => c.name())).toEqual(['import', 'create', 'status', 'export']);
  expect(enabled.commands.map(c => c.name()).filter(n => n !== 'campaign')).toEqual(fleet.commands.map(c => c.name()));
});
// These commands open CampaignStore, whose kernel lock requires Linux flock.
it.skipIf(process.platform !== 'linux')('imports, recovers status and exports using the real Commander actions without any executor', async () => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const historical = path.join(root, '20261024-command');
  const store = path.join(root, 'store');
  fs.mkdirSync(historical);
  fs.writeFileSync(path.join(historical, 'FILE.json'), JSON.stringify([[{ name: 'auteur', agent: 'sol', cwd: root }]]));
  await program().parseAsync(['node', 'buddy', 'autonomy', 'campaign', 'import', historical, '--dir', store, '--source-revision', source.revision]);
  expect(JSON.parse(log.mock.calls.at(-1)![0]).states[0]).toMatchObject({ state: 'queued', verdict: 'unknown' });
  await program().parseAsync(['node', 'buddy', 'colab', 'campaign', 'status', '--dir', store]);
  expect(JSON.parse(log.mock.calls.at(-1)![0]).manifest.mode).toBe('historical-observation');
  const target = path.join(root, 'export');
  await program().parseAsync(['node', 'buddy', 'autonomy', 'campaign', 'export', target, '--dir', store]);
  expect(fs.readFileSync(path.join(target, 'FILE.json'))).toEqual(fs.readFileSync(path.join(historical, 'FILE.json')));
});

it.skipIf(process.platform !== 'linux').each(['status', 'export'])('refuses %s on a historical source before creating any file', async (command) => {
  vi.stubEnv('CODEBUDDY_AUTONOMY_CAMPAIGN', 'true');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const historical = path.join(root, 'history');
  fs.mkdirSync(historical);
  const content = JSON.stringify([[{ name: 'auteur', agent: 'sol', cwd: root }]]);
  fs.writeFileSync(path.join(historical, 'FILE.json'), content);
  const args = ['node', 'buddy', 'autonomy', 'campaign', command];
  if (command === 'export') args.push(path.join(root, 'exported'));
  await expect(program().parseAsync([...args, '--dir', historical])).rejects.toThrow('CAMPAIGN_STORE_OVER_SOURCE');
  expect(fs.readdirSync(historical)).toEqual(['FILE.json']);
  expect(fs.readFileSync(path.join(historical, 'FILE.json'), 'utf8')).toBe(content);
  expect(fs.existsSync(path.join(root, 'exported'))).toBe(false);
});
