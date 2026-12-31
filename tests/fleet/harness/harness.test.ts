import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HarnessRegistry, parseStages } from '../../../src/fleet/harness/registry.js';
import { createHarnessLot, runHarnessLot } from '../../../src/fleet/harness/runner.js';
import { readVerdict } from '../../../src/fleet/harness/verdict.js';
import { requireIndependent } from '../../../src/fleet/harness/family.js';
import { createHarnessCommand } from '../../../src/commands/harness.js';
const author = { name: 'auteur', agent: 'astra' };
const reviewer = { name: 'revue', agent: 'deepseek' };
let root: string;
let registry: HarnessRegistry;
beforeEach(async () => {
  vi.stubEnv('CODEBUDDY_FLEET_HARNESS', 'true');
  root = await fs.mkdtemp(path.join(os.homedir(), 'harness-'));
  registry = new HarnessRegistry(root);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); });
describe('verdict', () => {
  it.each([
    ['## Verdict\nLIVRÉ', 'LIVRÉ'], ['## Verdict\r\n\r\n**PRÊT**', 'PRÊT'],
    ['```md\n## Verdict\nPRÊT\n```\n## Verdict\nÀ REPRENDRE', 'À REPRENDRE'],
    ['## Verdict final : NON LIVRÉ', 'NON LIVRÉ'], ['Verdict : sous reserve', 'SOUS RÉSERVE'],
    ['## Verdict\nPRÊTEMENT', ''], ['## Verdict\nPARTIELLEMENT', 'PARTIEL'],
    ['## Verdict\n???\n## Verdict\nPRÊT', ''],
  ])('%s', (text, expected) => expect(readVerdict(text)).toBe(expected));
});
it('is opt-in before disk access or launch', async () => {
  vi.stubEnv('CODEBUDDY_FLEET_HARNESS', 'false');
  const launch = vi.fn();
  await expect(registry.list()).rejects.toThrow('désactivé');
  await expect(createHarnessLot(registry, 'lot', author, reviewer)).rejects.toThrow('désactivé');
  await expect(runHarnessLot(registry, 'lot', launch)).rejects.toThrow('désactivé');
  expect(launch).not.toHaveBeenCalled(); expect(await fs.readdir(root)).toEqual([]);
});
it('rejects same family, aliases, model overrides and unknown identities before creation', async () => {
  for (const r of [{ ...reviewer, agent: 'terra' }, { ...reviewer, model: 'openai/gpt-6' }, { ...reviewer, agent: 'unknown' }]) {
    await expect(createHarnessLot(registry, 'lot', author, r)).rejects.toThrow('H6');
  }
  expect(() => requireIndependent({ agent: 'agy', model: 'claude-opus' }, { agent: 'claude' })).toThrow('H6');
  expect(() => requireIndependent({ agent: 'deepseek-grok-relais' }, { agent: 'grok' })).toThrow('H6');
  expect(() => requireIndependent({ agent: 'deepseek-grok-relais' }, { agent: 'deepseek' })).not.toThrow();
  expect(await fs.readdir(root)).toEqual([]);
});
it('runs author then independent review, persists status and never automatically merges', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  const launch = vi.fn(async ({ stage, role }) => ({ identity: stage, report: `## Verdict\n${role === 'author' ? 'LIVRÉ' : 'PRÊT'}` }));
  expect(await runHarnessLot(registry, 'lot', launch)).toBe('queue-ended-awaiting-pilot-review');
  expect(launch.mock.calls.map(([r]) => r.role)).toEqual(['author', 'reviewer']);
  expect(launch.mock.calls[1]?.[0].authorReport).toBe('## Verdict\nLIVRÉ');
  expect((await registry.show('lot')).stages.map(s => s.verdict)).toEqual(['LIVRÉ', 'PRÊT']);
  expect(JSON.parse(await fs.readFile(path.join(root, 'lot/TERMINE.json'), 'utf8')).automatic_merge).toBe(false);
  await expect(runHarnessLot(registry, 'lot', launch)).rejects.toThrow('arbitrage');
  expect(launch).toHaveBeenCalledTimes(2);
});
it('escalates after exactly two negative reviews and preserves both reports', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  const launch = vi.fn(async ({ stage, role }) => ({ identity: stage, report: `## Verdict\n${role === 'author' ? 'LIVRÉ' : 'À REPRENDRE'}` }));
  expect(await runHarnessLot(registry, 'lot', launch)).toBe('queue-ended-needs-attention');
  expect(launch).toHaveBeenCalledTimes(4);
  expect(launch.mock.calls[2]?.[0].previousReview).toContain('À REPRENDRE');
  expect(JSON.parse(await fs.readFile(path.join(root, 'lot/ESCALADE.json'), 'utf8')).negativeReviews).toBe(2);
  expect(await fs.readFile(path.join(root, 'lot/revue/RAPPORT-1.md'), 'utf8')).toContain('À REPRENDRE');
});
it('stops on missing verdict, launcher failure or effective family change', async () => {
  for (const mode of ['missing', 'failure', 'family']) {
    await createHarnessLot(registry, mode, author, reviewer);
    const launch = vi.fn(async () => {
      if (mode === 'failure') throw new Error('injected failure');
      return { identity: mode === 'family' ? reviewer : author, report: mode === 'missing' ? 'aucun' : '## Verdict\nLIVRÉ' };
    });
    expect(await runHarnessLot(registry, mode, launch)).toBe('queue-ended-needs-attention');
    expect(launch).toHaveBeenCalledTimes(1);
  }
});
it('rejects concurrent runs without removing the first run lock', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const first = runHarnessLot(registry, 'lot', async ({ stage }) => { entered(); await gate; return { identity: stage, report: '## Verdict\nNON LIVRÉ' }; });
  await started;
  await expect(runHarnessLot(registry, 'lot', vi.fn())).rejects.toThrow();
  expect(await fs.stat(path.join(root, 'lot/.harness.lock'))).toBeTruthy();
  release(); await first;
});
it('preserves existing data and refuses traversal and escaping links', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  await expect(createHarnessLot(registry, 'lot', author, reviewer)).rejects.toThrow();
  await expect(registry.show('../elsewhere')).rejects.toThrow('hors registre');
  await fs.symlink(path.dirname(root), path.join(root, 'outside'));
  await expect(registry.show('outside')).rejects.toThrow('hors registre');
  await fs.symlink(path.dirname(root), path.join(root, 'lot/auteur'));
  await expect(registry.show('lot')).rejects.toThrow('hors registre');
});
it('reads historical jobs without migration and reports malformed lots independently', async () => {
  await fs.mkdir(path.join(root, 'old'));
  const file = JSON.stringify({ jobs: [{ key: 'auteur', agent: 'AGY' }] });
  await fs.writeFile(path.join(root, 'old/FILE.json'), file);
  await fs.mkdir(path.join(root, 'broken'));
  await fs.writeFile(path.join(root, 'broken/FILE.json'), '{');
  expect((await registry.show('old')).stages[0]?.status).toBe('waiting');
  expect(await registry.list()).toHaveLength(2);
  expect(await fs.readFile(path.join(root, 'old/FILE.json'), 'utf8')).toBe(file);
  await expect(runHarnessLot(registry, 'old', vi.fn())).rejects.toThrow();
  expect(() => parseStages([[author, author]])).toThrow('dupliquée');
});
it('CLI list, show and status leave the registry unchanged', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  const before = await fs.readdir(path.join(root, 'lot'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const args of [['list'], ['status'], ['show', 'lot']]) {
    await createHarnessCommand().exitOverride().parseAsync(['--root', root, ...args], { from: 'user' });
  }
  expect(log).toHaveBeenCalledTimes(3);
  expect(await fs.readdir(path.join(root, 'lot'))).toEqual(before);
});

it('reads absolute reports and stage links anywhere inside the registry', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  await fs.mkdir(path.join(root, 'shared'));
  await fs.writeFile(path.join(root, 'shared/RAPPORT.md'), '## Verdict\nLIVRÉ');
  await fs.writeFile(path.join(root, 'shared/etat.json'), JSON.stringify({ status: 'reported-awaiting-pilot-review' }));
  await fs.symlink(path.join(root, 'shared'), path.join(root, 'lot/auteur'));
  await fs.writeFile(path.join(root, 'lot/FILE.json'), JSON.stringify([[{ ...author, report: path.join(root, 'lot/auteur/RAPPORT.md') }]]));
  expect((await registry.show('lot')).stages[0]).toEqual({ name: 'auteur', status: 'reported-awaiting-pilot-review', verdict: 'LIVRÉ' });
});

it('refuses absolute reports outside the registry even with a matching path prefix', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  await fs.writeFile(path.join(root, 'lot/FILE.json'), JSON.stringify([[{ ...author, report: root + '-outside/RAPPORT.md' }]]));
  await expect(registry.show('lot')).rejects.toThrow('hors registre');
});

it.each(['show', 'list', 'status'])('handles missing roots locally for %s without rejecting', async action => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const previousExit = process.exitCode;
  try {
    await expect(createHarnessCommand().parseAsync(['--root', path.join(root, 'absent'), action, ...(action === 'show' ? ['lot'] : [])], { from: 'user' })).resolves.toBeDefined();
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('racine introuvable'));
  } finally { process.exitCode = previousExit; }
});

it('handles refused lots locally without rejecting', async () => {
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const previousExit = process.exitCode;
  try {
    await expect(createHarnessCommand().parseAsync(['--root', root, 'show', '../outside'], { from: 'user' })).resolves.toBeDefined();
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('lot non consultable'));
  } finally { process.exitCode = previousExit; }
});

it('reads an absolute report inside an ordinary lot without links', async () => {
  await createHarnessLot(registry, 'lot', author, reviewer);
  await fs.mkdir(path.join(root, 'lot/auteur'));
  const report = path.join(root, 'lot/auteur/RAPPORT.md');
  await fs.writeFile(report, '## Verdict\nLIVRÉ');
  await fs.writeFile(path.join(root, 'lot/FILE.json'), JSON.stringify([[{ ...author, report }]]));
  expect((await registry.show('lot')).stages[0]?.verdict).toBe('LIVRÉ');
});

it('accepts an absolute report written with the configured registry alias', async () => {
  const alias = path.join(root, 'registry-alias');
  const actual = path.join(root, 'registry');
  await fs.mkdir(actual);
  await fs.symlink(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedRegistry = new HarnessRegistry(alias);
  await createHarnessLot(aliasedRegistry, 'lot', author, reviewer);
  const report = path.join(alias, 'lot', 'RAPPORT.md');
  await fs.writeFile(report, '## Verdict\nLIVRÉ');
  await fs.writeFile(path.join(actual, 'lot', 'FILE.json'), JSON.stringify([[{ ...author, report }]]));
  expect((await aliasedRegistry.show('lot')).stages[0]?.verdict).toBe('LIVRÉ');

  await fs.symlink(root, path.join(actual, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const outside = path.join(alias, 'outside', 'RAPPORT.md');
  await fs.writeFile(path.join(actual, 'lot', 'FILE.json'), JSON.stringify([[{ ...author, report: outside }]]));
  await expect(aliasedRegistry.show('lot')).rejects.toThrow('hors registre');
});

it('rejects a root that is a file before reading any lot', async () => {
  const file = path.join(root, 'file');
  await fs.writeFile(file, '{}');
  await expect(new HarnessRegistry(file).list()).rejects.toThrow('racine non répertoire');
});
