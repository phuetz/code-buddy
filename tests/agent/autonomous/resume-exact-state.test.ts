/**
 * Rule under test: a run is resumed only from a state its own writes can leave
 * behind, proven by fingerprints for all files together. Otherwise it is blocked
 * without writing, and `verified` always means that the edits are in the files.
 *
 * An interruption is a copy of the files and checkpoints taken right after a
 * given write of a real run, put back before `resume`.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import { runAgenticCodingCell } from '../../../src/agent/autonomous/agentic-coding-runner.js';
import { loadCheckpoint, saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';
import { removeTestDirAsync } from '../../helpers/tmp.js';

const chat = vi.hoisted(() => vi.fn());
vi.mock('../../../src/providers/auxiliary-llm.js', async importOriginal => ({
  ...await importOriginal<object>(),
  createAuxiliaryClient: () => ({ chat, getCurrentModel: () => 'test-model' }),
}));

type Edit = AgenticCodingTaskContract['edits'][number];
const edit = (file: string, find: string, replace: string): Edit =>
  ({ type: 'replace_text', path: file, find, replace, expectedOccurrences: 1 });
const CHECK = 'node docs/check.cjs';
const passesWhen = (file: string, text: string) =>
  `process.exit(require('fs').readFileSync('docs/${file}', 'utf8').includes('${text}') ? 0 : 1)`;

let root: string;
let repo: string;
let home: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'resume-exact-')));
  repo = path.join(root, 'repo');
  home = path.join(root, 'home');
  vi.stubEnv('CODEBUDDY_HOME', home);
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await promisify(execFile)('git', ['init'], { cwd: repo });
  chat.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.unstubAllEnvs();
  await removeTestDirAsync(root);
});

const put = async (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(repo, 'docs', file), text);
};
const read = async (...files: string[]) =>
  Promise.all(files.map(file => fs.readFile(path.join(repo, 'docs', file), 'utf8')));

function answer(...proposals: object[]): void {
  for (const proposal of proposals) {
    chat.mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: JSON.stringify(proposal) } }] });
  }
}
const propose = (...proposals: Edit[][]) =>
  answer(...proposals.map(edits => ({ summary: 'test', edits, risks: [], verificationNotes: [] })));

const isTarget = (file: unknown): file is string => typeof file === 'string' && file.startsWith(path.join(repo, 'docs'));

const copyTo = async (copy: string) => {
  await fs.cp(repo, path.join(copy, 'repo'), { recursive: true });
  await fs.cp(home, path.join(copy, 'home'), { recursive: true });
};

/**
 * Runs the task, then puts everything back as it was right after write number
 * `writes`, or while the model prepares its answer to a failed check.
 */
async function interrupt(edits: Edit[], writes: number | 'correction', task = 'test'): Promise<void> {
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify({
    repo, task, allowedPaths: ['docs/...'], verification: [CHECK], riskLevel: 'low',
    memoryPolicy: 'none', fleetPolicy: 'none', edits,
  }));
  const copy = path.join(root, 'copy');
  const write = fs.writeFile;
  let count = 0;
  const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
    await write(file, ...rest);
    if (!isTarget(file) || ++count !== writes) return;
    await copyTo(copy);
  });
  if (writes === 'correction') {
    chat.mockImplementationOnce(async () => {
      await copyTo(copy);
      throw new Error('interrupted');
    });
  }
  await runAgenticCodingCell({ taskFile, runId: 'r1', applyEdits: true, runVerification: true });
  spy.mockRestore();
  if (writes !== 'correction') expect(count).toBeGreaterThanOrEqual(writes);
  for (const [name, target] of [['repo', repo], ['home', home]] as const) {
    await fs.rename(target, path.join(root, `finished-${name}`));
    await fs.cp(path.join(copy, name), target, { recursive: true });
  }
  chat.mockReset();
}

async function resume(options: { applyEdits?: boolean } = { applyEdits: true }) {
  const spy = vi.spyOn(fs, 'writeFile');
  const report = await runAgenticCodingCell({ resume: 'r1', runVerification: true, ...options });
  const written = spy.mock.calls.map(([file]) => file).filter(isTarget).map(file => path.basename(file));
  spy.mockRestore();
  return { status: report.status, saved: (await loadCheckpoint('r1'))?.step, written };
}
const BLOCKED = { status: 'blocked', saved: 'blocked', written: [] };

const TWO = [edit('docs/a.md', 'old', 'new'), edit('docs/b.md', 'old', 'new')];
const OLD = { 'a.md': 'old\n', 'b.md': 'old\n' };

describe.each([true, false])('proposal interrupted (declared in the task=%s)', declared => {
  const start = async (edits: Edit[], writes: number) => {
    if (!declared) propose(edits);
    await interrupt(declared ? edits : [], writes);
  };

  it.each([[1, ['b.md']], [2, []]])('finishes the missing writes only, after write %i', async (writes, missing) => {
    await put({ ...OLD, 'check.cjs': passesWhen('b.md', 'new') });
    await start(TWO, writes);
    expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: missing });
    expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
  });

  it('does not apply twice an edit that contains its own search text', async () => {
    await put({ 'a.md': 'foo\n', 'check.cjs': passesWhen('a.md', 'bar') });
    await start([edit('docs/a.md', 'foo', 'foo bar')], 1);
    expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: [] });
    expect(await read('a.md')).toEqual(['foo bar\n']);
  });

  it('keeps what the user added after the first write', async () => {
    await put({ ...OLD, 'check.cjs': passesWhen('b.md', 'new') });
    await start(TWO, 1);
    await put({ 'a.md': 'new\nold mine\n' });
    expect(await resume()).toEqual(BLOCKED);
    expect(await read('a.md', 'b.md')).toEqual(['new\nold mine\n', 'old\n']);
  });

  it('keeps a line the user put back in the first file once the second is written', async () => {
    await put({ 'a.md': 'x\nkeep\n', 'b.md': 'old\n', 'check.cjs': passesWhen('b.md', 'new') });
    await start([edit('docs/a.md', 'keep\n', ''), TWO[1]!], 2);
    await put({ 'a.md': 'x\nkeep\n' });
    expect(await resume()).toEqual(BLOCKED);
    expect(await read('a.md', 'b.md')).toEqual(['x\nkeep\n', 'new\n']);
  });

  it.each([undefined, false])('does not certify a pending proposal with applyEdits=%s, and leaves it resumable', async applyEdits => {
    await put({ ...OLD, 'check.cjs': passesWhen('b.md', 'new') });
    await start(TWO, 1);
    await put({ 'check.cjs': 'process.exit(0)' });
    const saved = await loadCheckpoint('r1');
    expect(await resume(applyEdits === undefined ? {} : { applyEdits })).toMatchObject({ status: 'blocked', written: [] });
    expect(await loadCheckpoint('r1')).toEqual(saved);
    expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: ['b.md'] });
  });
});

it.each([['stops', { 'a.md': 'old\n' }, BLOCKED], ['resumes', {}, { status: 'verified', saved: 'verified', written: [] }]] as const)(
  '%s after the last write depending on the files, even if the check passes', async (_, change, expected) => {
    await put({ ...OLD, 'check.cjs': passesWhen('b.md', 'new') });
    propose(TWO);
    await interrupt([], 2);
    await put({ ...change, 'check.cjs': 'process.exit(0)' });
    expect(await resume()).toEqual(expected);
  });

it('finishes a corrected proposal interrupted between two files', async () => {
  await put({ ...OLD, 'check.cjs': passesWhen('a.md', 'new') });
  propose([edit('docs/a.md', 'old', 'wrong')], TWO);
  // Writes: wrong, new (a), new (b). Restoring a.md does not go through this writer.
  await interrupt([], 2);
  expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: ['b.md'] });
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
});

it.each([false, true])('handles an interruption while the model corrects itself (user edit=%s)', async changed => {
  await put({ ...OLD, 'check.cjs': passesWhen('b.md', 'new') });
  propose([TWO[0]!]);
  await interrupt([], 'correction');
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
  if (changed) await put({ 'a.md': 'old mine\n' });
  propose(TWO);
  expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: ['a.md', 'b.md'] });
  expect(await read('a.md', 'b.md')).toEqual([changed ? 'new mine\n' : 'new\n', 'new\n']);
});

it('puts the original files back when a resumed proposal fails its checks', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  await interrupt(TWO, 1);
  chat.mockRejectedValue(new Error('no model'));
  expect(await resume()).toMatchObject({ status: 'blocked', saved: 'blocked', written: ['b.md'] });
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
});

it('refuses before any write a file edited under two names', async () => {
  await put({ 'a.md': 'old\n', 'check.cjs': passesWhen('a.md', 'other') });
  await fs.writeFile(path.join(root, 'task.json'), JSON.stringify({
    repo, task: 'test', allowedPaths: ['docs/...'], verification: [CHECK], riskLevel: 'low',
    memoryPolicy: 'none', fleetPolicy: 'none',
    edits: [edit('docs/a.md', 'old', 'new'), edit('docs/./a.md', 'old', 'other')],
  }));
  const spy = vi.spyOn(fs, 'writeFile');
  const report = await runAgenticCodingCell({
    taskFile: path.join(root, 'task.json'), runId: 'r1', applyEdits: true, runVerification: true,
  });
  expect(report.status).toBe('blocked');
  expect(spy.mock.calls.map(([file]) => file).filter(isTarget)).toEqual([]);
  expect(await read('a.md')).toEqual(['old\n']);
});

it('never certifies when the check itself undoes the edits', async () => {
  await put({ ...OLD, 'check.cjs': "require('fs').writeFileSync('docs/a.md', 'old\\n')" });
  await interrupt(TWO, 2);
  expect(await resume()).toEqual(BLOCKED);
});

it('compares bytes, not decoded text', async () => {
  const file = path.join(repo, 'docs/a.md');
  await fs.writeFile(file, Buffer.from('e2206f6c640a', 'hex'));
  await put({ 'b.md': 'old\n', 'check.cjs': 'process.exit(0)' });
  await interrupt([TWO[1]!, TWO[0]!], 1);
  const changed = Buffer.from('e282206f6c640a', 'hex');
  await fs.writeFile(file, changed);
  expect(await resume()).toEqual(BLOCKED);
  expect(await fs.readFile(file)).toEqual(changed);
});

it('does not present an interrupted subtask as the whole task', async () => {
  await put({ ...OLD, 'check.cjs': "const r = f => require('fs').readFileSync('docs/' + f, 'utf8'); process.exit(r('a.md') === r('b.md') ? 1 : 0)" });
  const subtask = (title: string) => ({ title, task: title, allowedPaths: ['docs/...'], verification: [CHECK] });
  answer({ summary: 'plan', subtasks: [subtask('first'), subtask('second')] });
  // The check fails while both files are equal, so that the first subtask must write.
  propose([TWO[0]!]);
  await interrupt([], 1, 'Step 1 then step 2');
  const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
  expect(report.status).toBe('verified');
  // Both subtasks report; at the reviewed revision only the first one did.
  expect(report.verification).toHaveLength(2);
});

it.skipIf(process.platform === 'win32')('refuses a redirected link even when both targets have identical bytes', async () => {
  await put({ ...OLD, 'c.md': 'old\n', 'check.cjs': 'process.exit(0)' });
  await fs.symlink('b.md', path.join(repo, 'docs/link.md'));
  await interrupt([TWO[0]!, edit('docs/link.md', 'old', 'new')], 1);
  const link = path.join(repo, 'docs/link.md');
  await fs.rename(link, link + '.previous');
  await fs.symlink('c.md', link);
  expect(await resume()).toEqual(BLOCKED);
  expect(await read('b.md', 'c.md')).toEqual(['old\n', 'old\n']);
});

it('refuses a completed proposal when two different files have become one', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  await interrupt([TWO[0]!, edit('docs/b.md', 'old', 'other')], 2);
  expect((await resume()).status).toBe('verified');
  const second = path.join(repo, 'docs/b.md');
  await fs.rename(second, second + '.previous');
  await fs.link(path.join(repo, 'docs/a.md'), second);
  expect(await resume()).toMatchObject({ status: 'blocked', written: [] });
});

it('refuses a truncated applied history even when its only hash matches', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  await interrupt(TWO, 1);
  const point = (await loadCheckpoint('r1'))!;
  point.step = 'applied';
  point.proposalHashes!['docs/b.md']!.pop();
  await saveCheckpoint(point);
  expect(await resume()).toEqual({ ...BLOCKED, saved: 'applied' });
  expect(await loadCheckpoint('r1')).toEqual(point);
});

it('rolls back a resumed chain under equivalent names to its original bytes', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  await interrupt([TWO[0]!, edit('docs/./a.md', 'new', 'last')], 1);
  chat.mockRejectedValue(new Error('no model'));
  expect((await resume()).status).toBe('blocked');
  expect(await read('a.md')).toEqual(['old\n']);
});

it('keeps new content left by a failing check instead of undoing it', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  await interrupt(TWO, 2);
  await put({ 'check.cjs': "require('fs').appendFileSync('docs/a.md', 'mine'); process.exit(1)" });
  chat.mockRejectedValue(new Error('no model'));
  expect(await resume()).toEqual(BLOCKED);
  expect(await read('a.md', 'b.md')).toEqual(['new\nmine', 'new\n']);
});

it('does not certify a different correction when a deletion cannot be rolled back', async () => {
  await put({ 'a.md': 'old keep', 'b.md': 'old\n', 'check.cjs': passesWhen('b.md', 'new') });
  await interrupt([edit('docs/a.md', ' keep', '')], 1);
  propose([TWO[1]!]);
  expect(await resume()).toEqual(BLOCKED);
  expect(await read('b.md')).toEqual(['old\n']);
});

const plan = () => answer({ summary: 'plan', subtasks: ['first', 'second'].map(title =>
  ({ title, task: title, allowedPaths: ['docs/...'], verification: [CHECK] })) });

it('does not replace a pending proposal with a new decomposition', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  await interrupt(TWO, 1, 'Step 1 then step 2');
  plan();
  expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: ['b.md'] });
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
  expect(chat).not.toHaveBeenCalled();
});

it('does not discard declared edits when the task suggests decomposition', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  plan();
  const report = await runAgenticCodingCell({
    runId: 'r1', applyEdits: true, runVerification: true,
    contract: taskContract('Step 1 then step 2'),
  });
  expect(report.status).toBe('verified');
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
});

function taskContract(task: string): AgenticCodingTaskContract {
  return {
    repo, task, allowedPaths: ['docs/...'], verification: [CHECK], riskLevel: 'low',
    memoryPolicy: 'none', fleetPolicy: 'none', edits: TWO, output: 'text', maxFilesChanged: 4, maxToolRounds: 4,
  };
}

it('does not certify declared edits on a read-only first run', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  const report = await runAgenticCodingCell({
    runId: 'r1', applyEdits: false, runVerification: true, contract: taskContract('test'),
  });
  expect(report.status).toBe('blocked');
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
  expect(await loadCheckpoint('r1')).toBeNull();
  expect((await resume()).status).toBe('validation_failed');
  const retry = await runAgenticCodingCell({ runId: 'r1', applyEdits: true, runVerification: true, contract: taskContract('test') });
  expect(retry.status).toBe('verified');
});

it('preserves the applied checkpoint and recommends --resume for read-only verification', async () => {
  await put({ ...OLD, 'check.cjs': passesWhen('a.md', 'new') });
  const contract = taskContract('test');
  const options = { runId: 'r1', contract };
  expect((await runAgenticCodingCell({ ...options, applyEdits: true })).status).toBe('edited');
  const applied = await loadCheckpoint('r1');
  expect(applied?.step).toBe('applied');

  const report = await runAgenticCodingCell({ ...options, runVerification: true });
  expect(report.status).toBe('blocked');
  expect(report.verification).toEqual([]);
  expect(report.blockedReasons.join(' ')).toContain('--resume <runId>');
  expect(await loadCheckpoint('r1')).toEqual(applied);
  expect(await resume({ applyEdits: false })).toEqual({ status: 'verified', saved: 'applied', written: [] });
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
  expect(chat).not.toHaveBeenCalled();
});

it.each(['docs/a.md', './docs/a.md'])('accepts a ./docs/... scope for the direct edit path %s', async file => {
  await put({ ...OLD, 'check.cjs': passesWhen('a.md', 'new') });
  const report = await runAgenticCodingCell({
    runId: 'r1', applyEdits: true, runVerification: true,
    contract: { ...taskContract('test'), allowedPaths: ['./docs/...'], edits: [edit(file, 'old', 'new')] },
  });
  expect(report.status).toBe('verified');
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'old\n']);
});

it('keeps the high-risk scope guard for a direct contract written with ./', async () => {
  const file = 'src/security/fixture.md';
  const target = path.join(repo, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'old\n');
  const report = await runAgenticCodingCell({
    applyEdits: true,
    contract: { ...taskContract('test'), allowedPaths: ['./src/security/...'], edits: [edit(file, 'old', 'new')] },
  });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons).toContain('allowed path "src/security/..." touches a high-risk scope');
  expect(await fs.readFile(target, 'utf8')).toBe('old\n');
});

it.each([
  { stage: 'first check', declared: true, driftOn: 'new', exitCode: 127, reason: 'safety policy check.' },
  { stage: 'initial proposal', declared: false, driftOn: 'corrected', exitCode: 127, reason: 'after applying initial edits.' },
  { stage: 'correction', declared: true, driftOn: 'corrected', exitCode: 127, reason: 'during self-correction loop.' },
  { stage: 'iteration limit', declared: true, driftOn: 'corrected', exitCode: 1, reason: 'Maximum iterations (1) reached' },
  { stage: 'before correction', declared: true, driftOn: 'new', exitCode: 1, reason: 'Cannot prove a complete rollback' },
])('reports both modified files in the result and checkpoint at $stage', async ({ declared, driftOn, exitCode, reason }) => {
  await put({
    ...OLD,
    'check.cjs': `
      const fs = require('node:fs');
      if (fs.readFileSync('docs/a.md', 'utf8') === ${JSON.stringify(driftOn + '\n')}) {
        fs.appendFileSync('docs/a.md', 'formatter\\n');
        process.exit(${exitCode});
      }
      process.exit(1);
    `,
  });
  propose(TWO.map(({ path }) => edit(path, 'old', 'corrected')));
  const contract = taskContract('test');
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify({ ...contract, edits: declared ? contract.edits : [] }));
  const report = await runAgenticCodingCell({
    runId: 'r1', applyEdits: true, runVerification: true, maxIterations: 1, taskFile,
  });

  expect(report.status).toBe('blocked');
  expect(await read('a.md', 'b.md')).toEqual([`${driftOn}\nformatter\n`, `${driftOn}\n`]);
  expect(report.blockedReasons).toHaveLength(1);
  expect(report.blockedReasons[0]).toContain(reason);
  expect(report.blockedReasons[0]).toMatch(/Files remain modified.*docs\/a\.md, docs\/b\.md/);
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
  if (driftOn === 'new') expect(chat).not.toHaveBeenCalled();
});

it('preserves the provider error after restoring the failed proposal', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify(taskContract('test')));
  chat.mockRejectedValueOnce(new Error('provider unavailable'));
  const report = await runAgenticCodingCell({
    runId: 'r1', applyEdits: true, runVerification: true, maxIterations: 1, taskFile,
  });

  expect(chat).toHaveBeenCalledTimes(1);
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons[0]).toContain('provider unavailable');
  expect(report.blockedReasons[0]).not.toContain('Files remain modified');
  expect(report.editResults.some(result => result.status === 'applied')).toBe(false);
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
});

it('refuses to skip a missing subtask report', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  const contract = { ...taskContract('test'), edits: [] };
  await saveCheckpoint({
    runId: 'r1', contract, options: {}, step: 'decomposed', timestamp: new Date().toISOString(),
    currentSubtaskIndex: 1, reports: [], subtasks: [taskContract('first'), contract],
  });
  expect(await resume()).toEqual(BLOCKED);
});

it('joins the histories of successive subtasks on the same file', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  const contract = { ...taskContract('test'), edits: [] };
  await saveCheckpoint({
    runId: 'r1', contract, options: {}, step: 'decomposed', timestamp: new Date().toISOString(),
    currentSubtaskIndex: 0, reports: [], subtasks: [
      { ...contract, edits: [TWO[0]!] },
      { ...contract, edits: [edit('docs/a.md', 'new', 'last')] },
    ],
  });
  expect((await resume()).status).toBe('verified');
  expect((await loadCheckpoint('r1'))?.proposalHashes?.['docs/a.md']).toHaveLength(3);
  expect(await resume()).toEqual({ status: 'verified', saved: 'verified', written: [] });
  expect(await read('a.md')).toEqual(['last\n']);
});

it('never restarts from the task file when the requested checkpoint is missing', async () => {
  await put({ 'a.md': 'foo bar', 'check.cjs': 'process.exit(0)' });
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify({
    ...taskContract('test'), edits: [edit('docs/a.md', 'foo', 'foo bar')],
  }));
  const report = await runAgenticCodingCell({
    taskFile, resume: 'missing', runId: 'missing', applyEdits: true, runVerification: true,
  });
  expect(await read('a.md')).toEqual(['foo bar']);
  expect(report.status).toBe('validation_failed');
});

it('reports only the verified correction after an applied checkpoint', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  await interrupt([TWO[0]!], 1);
  const point = (await loadCheckpoint('r1'))!;
  await saveCheckpoint({ ...point, step: 'applied' });
  await put({ 'check.cjs': passesWhen('b.md', 'new') });
  propose([TWO[1]!]);
  const report = await runAgenticCodingCell({ resume: 'r1', applyEdits: true, runVerification: true });
  expect(report.status).toBe('verified');
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'new\n']);
  expect(report.editResults.map(result => result.path)).toEqual(['docs/b.md']);
});

it.each(['preview', 'preflight', 'verification'])('preserves applied state during read-only %s', async mode => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  const contract = taskContract('test');
  const options = { runId: 'r1', contract };
  expect((await runAgenticCodingCell({ ...options, applyEdits: true })).status).toBe('edited');
  const saved = await loadCheckpoint('r1');
  if (mode === 'verification') {
    expect(await resume({})).toEqual({ status: 'verification_failed', saved: 'applied', written: [] });
  } else {
    await runAgenticCodingCell({ ...options, previewEdits: mode === 'preview' });
  }
  expect(await loadCheckpoint('r1')).toEqual(saved);
  expect(await read('a.md', 'b.md')).toEqual(['new\n', 'new\n']);
  expect(chat).not.toHaveBeenCalled();
});

it.each([
  ['././src/security/...', 'blocked'],
  ['src/./security/...', 'blocked'],
  ['src//security/...', 'blocked'],
  ['src/...', 'blocked'],
  ['SRC/Security/...', 'blocked'],
  ['Deploy/...', 'blocked'],
  ['.GitHub/...', 'blocked'],
  ['" /etc/fixture"', 'validation_failed'],
  ['src/config/en', 'ready'],
  ['src/config/env', 'blocked'],
  ['docs/../', 'validation_failed'],
  ['././..', 'validation_failed'],
  ['././.', 'validation_failed'],
  ['././...', 'validation_failed'],
])('validates scope %s for file and direct contracts', async (scope, status) => {
  const contract = { ...taskContract('test'), allowedPaths: [scope], edits: [] };
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify(contract));
  for (const input of [{ contract }, { taskFile }]) {
    expect((await runAgenticCodingCell({ ...input, applyEdits: true })).status).toBe(status);
  }
});

it('refuses traversal in declared edit paths and validates the direct contract schema', async () => {
  const contract = { ...taskContract('test'), edits: [edit('docs/../fixture.md', 'old', 'new')] };
  await fs.writeFile(path.join(repo, 'fixture.md'), 'old');
  const report = await runAgenticCodingCell({ contract, applyEdits: true, previewEdits: true });
  expect(report.status).toBe('validation_failed');
  expect(report.editPreviews).toEqual([]);
  expect((await runAgenticCodingCell({ contract: { ...taskContract('test'), maxFilesChanged: 0 } })).status)
    .toBe('validation_failed');
});

it.each(['declared', 'initial', 'correction', 'resume'])('stops on failed rollback of the %s proposal', async stage => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  const contract = taskContract('test');
  const taskFile = path.join(root, 'task.json');
  if (stage === 'resume') await interrupt(TWO, 1);
  const correction = TWO.map(({ path }) => edit(path, 'old', 'candidate'));
  if (stage === 'initial' || stage === 'correction') propose(correction);
  if (stage !== 'resume') {
    await fs.writeFile(taskFile, JSON.stringify({ ...contract, edits: stage === 'initial' ? [] : TWO }));
  }
  // With a resumed proposal only the second file is still to be written.
  const refused = stage === 'resume' ? 'b.md' : 'a.md';
  const write = fs.writeFile;
  vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
    if (file === path.join(repo, 'docs', 'b.md') && data === (stage === 'declared' || stage === 'resume' ? 'new\n' : 'candidate\n')) {
      await write(file, 'partial\n');
      throw new Error('test write refused');
    }
    if (file === path.join(repo, 'docs', refused) && data.toString() === 'old\n'
      && (stage !== 'correction' || chat.mock.calls.length > 0)) throw new Error('test restore refused');
    return write(file, data, options);
  });
  syncBuiltinESMExports();
  const report = await runAgenticCodingCell({
    ...(stage === 'resume' ? { resume: 'r1' } : { taskFile, runId: 'r1' }),
    applyEdits: true, runVerification: stage !== 'declared', maxIterations: 2,
  });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('test write refused');
  expect(report.blockedReasons.join(' ')).toContain(`docs/${refused} (test restore refused)`);
  expect(report.editResults).toContainEqual(expect.objectContaining({ path: `docs/${refused}`, status: 'failed' }));
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
  expect(chat).toHaveBeenCalledTimes(stage === 'initial' || stage === 'correction' ? 1 : 0);
});

it('restores original bytes when storing the applied checkpoint fails', async () => {
  await put(OLD);
  const file = path.join(repo, 'docs/a.md');
  const original = Buffer.concat([Buffer.from([0xff]), Buffer.from('old\n')]);
  await fs.writeFile(file, original);
  const rename = fs.rename;
  vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
    if (String(target).endsWith('state.json') && (await fs.readFile(source, 'utf8')).includes('"step": "applied"')) {
      throw new Error('test checkpoint refused');
    }
    return rename(source, target);
  });
  const report = await runAgenticCodingCell({ runId: 'r1', contract: taskContract('test'), applyEdits: true });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('test checkpoint refused');
  expect(report.blockedReasons.join(' ')).not.toContain('Self-improvement');
  expect(await fs.readFile(file)).toEqual(original);
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked' });
});

it('restores applied edits when provider setup throws', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(1)' });
  vi.spyOn(await import('../../../src/providers/auxiliary-llm.js'), 'createAuxiliaryClient')
    .mockImplementation(() => { throw new Error('test provider setup refused'); });
  const report = await runAgenticCodingCell({
    runId: 'r1', contract: taskContract('test'), applyEdits: true, runVerification: true,
  });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('test provider setup refused');
  expect(report.editResults.some(result => result.status === 'applied')).toBe(false);
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked' });
});

it('accepts a chained correction in a direct contract', async () => {
  await put({ ...OLD, 'check.cjs': passesWhen('a.md', 'final') });
  propose([edit('docs/a.md', 'old', 'intermediate'), edit('docs/a.md', 'intermediate', 'final')]);
  const report = await runAgenticCodingCell({
    runId: 'r1', contract: { ...taskContract('test'), maxFilesChanged: 2 }, applyEdits: true, runVerification: true, maxIterations: 1,
  });
  expect(report.status).toBe('verified');
  expect(await read('a.md', 'b.md')).toEqual(['final\n', 'old\n']);
});

it('enforces maxFilesChanged on a generated proposal', async () => {
  await put({ ...OLD, 'check.cjs': passesWhen('a.md', 'new') });
  propose(TWO, TWO);
  const taskFile = path.join(root, 'task.json');
  await fs.writeFile(taskFile, JSON.stringify({ ...taskContract('test'), edits: [], maxFilesChanged: 1 }));
  const report = await runAgenticCodingCell({ taskFile, applyEdits: true, runVerification: true, maxIterations: 1 });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('maxFilesChanged');
  expect(await read('a.md', 'b.md')).toEqual(['old\n', 'old\n']);
});

it('verifies a legacy applied checkpoint with an aliased scope', async () => {
  await put({ ...OLD, 'check.cjs': 'process.exit(0)' });
  const contract = taskContract('test');
  expect((await runAgenticCodingCell({ runId: 'r1', contract, applyEdits: true })).status).toBe('edited');
  const checkpoint = (await loadCheckpoint('r1'))!;
  checkpoint.contract.allowedPaths = ['./docs/...'];
  await saveCheckpoint(checkpoint);
  expect(await resume({})).toEqual({ status: 'verified', saved: 'applied', written: [] });
  expect(await loadCheckpoint('r1')).toEqual(checkpoint);
});

it('records a declared edit preflight refusal in its checkpoint', async () => {
  await put(OLD);
  const contract = { ...taskContract('test'), edits: [edit('docs/a.md', 'absent', 'new')] };
  const report = await runAgenticCodingCell({ runId: 'r1', contract, applyEdits: true });
  expect(report.status).toBe('blocked');
  expect(report.blockedReasons.join(' ')).toContain('expected 1 occurrence(s), found 0');
  expect(await loadCheckpoint('r1')).toMatchObject({ step: 'blocked', blockedReasons: report.blockedReasons });
  expect(await read('a.md')).toEqual(['old\n']);
});
