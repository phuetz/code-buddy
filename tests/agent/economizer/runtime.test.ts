import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { trustProjectFixtures } from '../../helpers/project-trust.js';
import { beginEconomizerTurn, EconomizerTurn, restoreEconomizerTools } from '../../../src/agent/economizer/runtime.js';
import { loadEconomizerConfig } from '../../../src/agent/economizer/config.js';
import { readState } from '../../../src/agent/economizer/store.js';
import type { CodeBuddyTool } from '../../../src/codebuddy/tools.js';

const tool = (name: string): CodeBuddyTool => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
let cwd: string;
beforeEach(() => {
  cwd = join(homedir(), `repo-${crypto.randomUUID()}`);
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv('CODEBUDDY_HOME', join(cwd, 'user-state'));
  for (const flag of ['TOOLS', 'FACTS', 'JUDGE', 'COST']) vi.stubEnv(`CODEBUDDY_ECONOMIZER_${flag}`, 'false');
});
afterEach(() => vi.unstubAllEnvs());
const enabled = (flag: string) => vi.stubEnv(`CODEBUDDY_ECONOMIZER_${flag}`, 'true');
const commands = (turn: EconomizerTurn, failed = true) => {
  if (failed) turn.observe('bash', JSON.stringify({ command: 'pytest -q' }), { success: false });
  turn.observe('bash', JSON.stringify({ command: 'python -m pytest -q' }), { success: true });
};

describe('repository economizer', () => {
  it('has no instance or changed bytes with absent flags', () => {
    for (const flag of ['TOOLS', 'FACTS', 'JUDGE', 'COST']) delete process.env[`CODEBUDDY_ECONOMIZER_${flag}`];
    expect(beginEconomizerTurn(cwd, 's')).toBeUndefined();
    const tools = [tool('bash'), tool('rare')];
    const turn = new EconomizerTurn(cwd, 's');
    expect(turn.filterTools(tools)).toBe(tools);
    expect(JSON.stringify(turn.filterTools(tools))).toBe(JSON.stringify(tools));
    expect(turn.initialContext()).toBeNull();
  });
  it('prunes at 5 distinct sessions, protects core, used and discovered tools, restores', async () => {
    enabled('TOOLS');
    const tools = ['bash', 'str_replace_editor', 'tool_search', 'rare', 'used'].map(tool);
    for (let i = 0; i < 5; i++) {
      const turn = new EconomizerTurn(cwd, `s${i}`);
      expect(turn.filterTools(tools)).toBe(tools);
      turn.observe('used', '{}', { success: true });
      await turn.finish();
    }
    const turn = new EconomizerTurn(cwd, 's5');
    expect(turn.filterTools(tools).map(t => t.function.name)).toEqual(['bash', 'str_replace_editor', 'tool_search', 'used']);
    expect(turn.filterTools(tools, ['rare'])).toBe(tools);
    expect(restoreEconomizerTools(cwd)).toBe(true);
    expect(new EconomizerTurn(cwd, 's6').filterTools(tools)).toBe(tools);
  });
  it('needs 10 prompts and at least 2 sessions; current session is excluded', async () => {
    enabled('TOOLS');
    const tools = [tool('rare')];
    for (let i = 0; i < 10; i++) {
      const turn = new EconomizerTurn(cwd, i < 9 ? 'same' : 'second');
      expect(turn.filterTools(tools)).toBe(tools);
      await turn.finish();
    }
    expect(new EconomizerTurn(cwd, 'second').filterTools(tools)).toBe(tools);
    expect(new EconomizerTurn(cwd, 'third').filterTools(tools)).toEqual([]);
  });
  it.each([undefined, 'true'])('retires on one contradiction without an open review (flag %s)', async flag => {
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', flag);
    enabled('FACTS');
    for (const id of ['a', 'a', 'b', 'c']) {
      const turn = new EconomizerTurn(cwd, id);
      expect(turn.initialContext()).toBeNull();
      commands(turn);
      await turn.finish();
    }
    const turn = new EconomizerTurn(cwd, 'd');
    expect(turn.initialContext()).toContain('python -m pytest');
    turn.observe('bash', JSON.stringify({ command: 'python -m pytest -q' }), { success: false });
    await turn.finish();
    expect(new EconomizerTurn(cwd, 'e').initialContext()).toBeNull();
    const state = readState(turn.directory, turn.config);
    expect(state.facts[0]?.retired).toBe(true);
  });
  it('does not learn from success alone or from contradictory evidence in the same session', async () => {
    enabled('FACTS');
    const turn = new EconomizerTurn(cwd, 'a');
    commands(turn, false);
    await turn.finish();
    expect(readState(turn.directory, turn.config).facts).toEqual([]);
  });
  it('rejects secrets before persisting observations', async () => {
    enabled('FACTS');
    const turn = new EconomizerTurn(cwd, 'a');
    turn.observe('bash', JSON.stringify({ command: 'pytest --token=ghp_' + 'a'.repeat(36) }), { success: false });
    commands(turn, false);
    await turn.finish();
    expect(readFileSync(join(turn.directory, 'state.json'), 'utf8')).not.toContain('ghp_');
    expect(readState(turn.directory, turn.config).facts).toEqual([]);
  });
  it('injects at most one redirection and leaves failures/low confidence alone', async () => {
    enabled('JUDGE');
    const judge = vi.fn().mockResolvedValue({ stuck: true, confidence: 0.7, redirect: 'Inspecter la configuration.' });
    const turn = new EconomizerTurn(cwd, 'a');
    expect(await turn.redirect(judge)).toContain('Inspecter');
    expect(await turn.redirect(judge)).toBeNull();
    expect(judge).toHaveBeenCalledTimes(1);
    expect(await new EconomizerTurn(cwd, 'b').redirect(async () => { throw Error('offline'); })).toBeNull();
    expect(await new EconomizerTurn(cwd, 'c').redirect(async () => ({ stuck: true, confidence: 0.69, redirect: 'Inspecter' }))).toBeNull();
  });
  it('ignores invalid config and fails open on a locked store', async () => {
    enabled('TOOLS');
    mkdirSync(process.env.CODEBUDDY_HOME!, { recursive: true });
    writeFileSync(join(process.env.CODEBUDDY_HOME!, 'economizer.json'), '{"prunePrompts":0}');
    expect(loadEconomizerConfig().prunePrompts).toBe(10);
    const turn = new EconomizerTurn(cwd, 'a');
    mkdirSync(turn.directory, { recursive: true });
    writeFileSync(join(turn.directory, '.lock'), '');
    await expect(turn.finish()).resolves.toBeUndefined();
    expect(restoreEconomizerTools(cwd)).toBe(false);
  });
});

it('analysis runs every three distinct sessions and never self-confirms proposals', async () => {
  enabled('FACTS');
  vi.stubEnv('CODEBUDDY_ECONOMIZER_ANALYSIS', 'true');
  const analyze = vi.fn().mockResolvedValue([{ failed: 'npm test', working: 'npm run test:unit' }]);
  for (const session of ['a', 'a', 'b', 'c']) {
    const turn = new EconomizerTurn(cwd, session);
    await turn.finish(analyze);
  }
  expect(analyze).toHaveBeenCalledTimes(1);
  const turn = new EconomizerTurn(cwd, 'd');
  expect(turn.initialContext()).toBeNull();
  expect(readState(turn.directory, turn.config).proposals).toEqual([{ failed: 'npm test', working: 'npm run test:unit' }]);
});

it('a hanging judge times out and cannot inject a late redirection', async () => {
  enabled('JUDGE');
  mkdirSync(process.env.CODEBUDDY_HOME!, { recursive: true });
  writeFileSync(join(process.env.CODEBUDDY_HOME!, 'economizer.json'), '{"auxiliaryTimeoutMs":5}');
  const turn = new EconomizerTurn(cwd, 'a');
  expect(await turn.redirect(() => new Promise(() => {}))).toBeNull();
  expect(await turn.redirect(async () => ({ stuck: true, confidence: 1, redirect: 'Inspecter' }))).toBeNull();
});

it('shares repository evidence with subdirectories, but not another repository', async () => {
  enabled('TOOLS');
  mkdirSync(join(cwd, '.git'));
  mkdirSync(join(cwd, 'src'));
  const root = new EconomizerTurn(cwd, 'a');
  const nested = new EconomizerTurn(join(cwd, 'src'), 'b');
  expect(nested.directory).toBe(root.directory);
  const other = join(cwd, 'other');
  mkdirSync(join(other, '.git'), { recursive: true });
  expect(new EconomizerTurn(other, 'c').directory).not.toBe(root.directory);
});

it('accounts auxiliary costs even when a reporting callback fails', async () => {
  enabled('JUDGE');
  const report = vi.fn(() => { throw Error('reporting unavailable'); });
  const turn = new EconomizerTurn(cwd, 'a', report);
  turn.recordAuxiliary(0.01);
  turn.recordAuxiliary(0.02, 'analysis');
  await turn.finish();
  expect(report).toHaveBeenCalledTimes(2);
  expect(readState(turn.directory, turn.config).metrics).toMatchObject({ auxiliaryCalls: 2, judgeUsd: 0.01, analysisUsd: 0.02, auxiliaryUsd: 0.03 });
});

describe('economizer contradiction review', () => {
  trustProjectFixtures();
  it('keeps facts after isolated failures and requires three independent reversals and a reviewer', async () => {
    enabled('FACTS');
    vi.stubEnv('CODEBUDDY_LESSON_RETIREMENT_REVIEW', 'true');
    const { openLessonRetirement } = await import('../../../src/agent/lesson-retirement.js');
    const nested = join(cwd, 'src');
    mkdirSync(join(cwd, '.git'));
    mkdirSync(nested);
    const start = async (id: string, dir = cwd) => {
      const turn = new EconomizerTurn(dir, id);
      turn.review = await openLessonRetirement(dir);
      return turn;
    };
    for (const id of ['a', 'b', 'c']) {
      const turn = await start(id, id === 'e' ? nested : cwd);
      commands(turn);
      await turn.finish();
    }
    for (const id of ['isolated', 'd', 'd', 'e', 'f']) {
      const turn = await start(id, id === 'e' ? nested : cwd);
      expect(turn.initialContext()).toContain('python -m pytest');
      expect(turn.review?.list()).toHaveLength(0);
      turn.observe('bash', JSON.stringify({ command: 'python -m pytest -q' }), { success: false });
      if (id !== 'isolated') turn.observe('bash', JSON.stringify({ command: 'pytest -q' }), { success: true });
      await turn.finish();
    }
    const turn = await start('g');
    expect(turn.initialContext()).toContain('python -m pytest');
    const [item] = turn.review!.list();
    expect(item?.source).toBe('economizer');
    turn.review!.decide(item!.id, 'accept', 'reviewer');
    expect((await start('h')).initialContext()).toBeNull();
    expect(new EconomizerTurn(cwd, 'read-only').initialContext()).toBeNull();
    const child = await start('nested', nested);
    expect.soft(child.initialContext()).toBeNull();
    expect.soft(new EconomizerTurn(nested, 'read-only').initialContext()).toBeNull();
    expect(child.review!.list()).toContainEqual(expect.objectContaining({ id: item!.id, status: 'retired' }));
    child.review!.decide(item!.id, 'restore', 'reviewer');
    expect((await start('i')).initialContext()).toContain('python -m pytest');
  });
});
