import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgenticCodingTaskContract } from '../../../src/agent/autonomous/agentic-coding-contract.js';
import { runAgenticCodingCell } from '../../../src/agent/autonomous/agentic-coding-runner.js';
import { loadCheckpoint, saveCheckpoint } from '../../../src/agent/autonomous/checkpoint-manager.js';
import { resumeProposal } from '../../../src/agent/autonomous/verification-loop.js';

let repo: string;
let file: string;
const runId = 'interruption';
const options = { runId, taskFile: 'task.json', applyEdits: true, runVerification: true };
function proposal(find: string, replace: string, timestamp = new Date().toISOString()) {
  const contract: AgenticCodingTaskContract = {
    repo, task: 'Review interrupted edits', allowedPaths: ['docs/...'], riskLevel: 'low',
    verification: ['node -e "console.log(1)"'], maxFilesChanged: 2, maxToolRounds: 5,
    memoryPolicy: 'none', fleetPolicy: 'none', output: 'text',
    edits: [{ type: 'replace_text', path: 'docs/a.md', find, replace, expectedOccurrences: 1 }],
  };
  return { runId, contract, options, timestamp, step: 'proposal_generated' as const };
}

beforeEach(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-review-'));
  vi.stubEnv('CODEBUDDY_HOME', root);
  vi.stubEnv('GROK_API_KEY', 'test-dummy-key-not-used');
  repo = path.join(root, 'repo');
  file = path.join(repo, 'docs/a.md');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await promisify(execFile)('git', ['init'], { cwd: repo });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  const archive = path.join(os.tmpdir(), 'A-SUPPRIMER');
  await fs.mkdir(archive, { recursive: true });
  await fs.rename(path.dirname(repo), path.join(archive, path.basename(path.dirname(repo))));
});

async function checkBlocked() {
  const before = await fs.readFile(file, 'utf8');
  const report = await runAgenticCodingCell({ resume: runId, applyEdits: true });
  const saved = await loadCheckpoint(runId);
  expect({
    status: report.status, saved: saved?.step, text: await fs.readFile(file, 'utf8'),
  }).toEqual({ status: 'blocked', saved: 'blocked', text: before });
}

it('keeps a user insertion inside a completed replacement', async () => {
  await fs.writeFile(file, 'ab');
  await saveCheckpoint(proposal('ab', 'ac'));
  await fs.writeFile(file, 'ac');
  await fs.writeFile(file, 'abc'); // user inserts b between a and c
  await checkBlocked();
});

it('does not certify an unrelated occurrence after the user edits the target', async () => {
  await fs.writeFile(file, 'cat dog');
  await saveCheckpoint(proposal('cat', 'dog'));
  await fs.writeFile(file, 'cart dog'); // no proposal write, user inserts r
  await checkBlocked();
});

it('does not infer path continuity from an old inode in a renamed directory', async () => {
  await fs.writeFile(file, 'x!!');
  const backup = path.join(path.dirname(repo), 'backup');
  await fs.mkdir(backup);
  const old = path.join(backup, 'a.md');
  await fs.writeFile(old, 'x! user');
  const stat = await fs.stat(old);
  await new Promise(resolve => setTimeout(resolve, 2200));
  const point = proposal('x!', 'x');
  await saveCheckpoint(point);
  await fs.writeFile(file, 'x!');
  await fs.rename(path.dirname(file), path.join(path.dirname(repo), 'previous'));
  await fs.rename(backup, path.dirname(file));
  const current = await fs.stat(file);
  console.log('directory rename', stat.ctimeMs, current.ctimeMs, Date.parse(point.timestamp));
  await checkBlocked();
});

it('does not write even transiently when a second target disappeared', async () => {
  const point = proposal('old', 'new');
  point.contract.edits.push({ ...point.contract.edits[0]!, path: 'docs/missing.md' });
  await fs.writeFile(file, 'old');
  const writes = vi.spyOn(fs, 'writeFile');
  await expect(resumeProposal(point, options)).rejects.toThrow('missing.md');
  expect(await fs.readFile(file, 'utf8')).toBe('old');
  expect(writes.mock.calls.filter(([target]) => target === file).map(([, data]) => data)).toEqual([]);
});

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

async function attempt(find: string, replace: string, text: string, timestamp: string, hashed = false) {
  await fs.writeFile(file, text);
  let ok = true;
  try {
    const point = proposal(find, replace, timestamp);
    const proposalHashes = hashed ? { 'docs/a.md': [digest(find), digest(replace)] } : undefined;
    await resumeProposal({ ...point, proposalHashes }, options);
  } catch (error) {
    expect(String(error)).toContain('Scoped edits failed');
    ok = false;
  }
  return { ok, after: await fs.readFile(file, 'utf8') };
}

it('enumerates every single-letter insertion after a completed edit', async () => {
  const words = ['a', 'b', 'aa', 'ab', 'ba', 'bb'];
  const tally = { blocked: 0, intact: 0, changed: 0, blockedChanged: 0 };
  const examples: string[] = [];
  for (const find of words) for (const replace of [...words, 'aaa', 'aab', 'aba', 'abb', 'baa', 'bab', 'bba', 'bbb']) {
    if (find === replace) continue;
    for (let i = 0; i <= replace.length; i++) for (const letter of 'ab') {
      const text = replace.slice(0, i) + letter + replace.slice(i);
      const { ok, after } = await attempt(find, replace, text, '');
      if (text === after) tally[ok ? 'intact' : 'blocked']++;
      else {
        tally[ok ? 'changed' : 'blockedChanged']++;
        if (examples.length < 5) examples.push(JSON.stringify({ find, replace, i, letter, text, after }));
      }
    }
  }
  console.log('insertions', JSON.stringify({ tally, examples }));
  expect(tally.changed + tally.blockedChanged).toBe(0);
});

it.each([false, true])('measures refusals at known stages without any user edit (hashes=%s)', async hashed => {
  const words = ['a', 'b', 'aa', 'ab', 'ba', 'bb'];
  for (const done of [false, true]) {
    const tally = { correct: 0, wrong: 0, blocked: 0, blockedChanged: 0 };
    for (const find of words) for (const replace of ['', ...words]) {
      if (find === replace) continue;
      const text = done ? replace : find;
      const { ok, after } = await attempt(find, replace, text, '', hashed);
      if (ok) tally[after === replace ? 'correct' : 'wrong']++;
      else tally[after === text ? 'blocked' : 'blockedChanged']++;
    }
    console.log('control', JSON.stringify({ done, tally }));
    expect(tally.wrong + tally.blockedChanged).toBe(0);
    expect(tally.correct).toBe(hashed ? 36 : 0);
    expect(tally.blocked).toBe(hashed ? 0 : 36);
  }
});

it('requires fingerprints for both old content and a write with restored mtime', async () => {
  const b = path.join(repo, 'docs/b.md');
  await fs.writeFile(file, 'x!');
  await fs.writeFile(b, 'x!');
  const prior = await fs.stat(file);
  await new Promise(resolve => setTimeout(resolve, 2200));
  const point = proposal('x!', 'x');
  await fs.writeFile(file, 'x!');
  await fs.utimes(file, prior.atime, prior.mtime);
  const recent = await fs.stat(file);
  console.log('utimes', prior.ctimeMs, recent.ctimeMs, recent.mtimeMs, Date.parse(point.timestamp));
  await expect(resumeProposal(point, options)).rejects.toThrow('ambiguous');
  expect(await fs.readFile(file, 'utf8')).toBe('x!');
  point.contract.edits[0]!.path = 'docs/b.md';
  await expect(resumeProposal(point, options)).rejects.toThrow('ambiguous');
  expect(await fs.readFile(b, 'utf8')).toBe('x!');
  await resumeProposal({ ...point, proposalHashes: { 'docs/b.md': [digest('x!'), digest('x')] } }, options);
  expect(await fs.readFile(b, 'utf8')).toBe('x');
});

it('measures refusals when a later edit restores an earlier search string', async () => {
  let blocked = 0;
  for (const a of 'abc') for (const b of 'abc') for (const c of 'abc') {
    if (new Set([a, b, c]).size !== 3) continue;
    // a c -> b c -> b a. Only the last stage fits, assuming no user edits.
    const point = proposal(a, b, '');
    point.contract.edits.push({ ...point.contract.edits[0]!, find: c, replace: a });
    await fs.writeFile(file, b + a);
    try {
      await resumeProposal(point, options);
    } catch (error) {
      expect(String(error)).toContain('ambiguous');
      blocked++;
    }
    expect(await fs.readFile(file, 'utf8')).toBe(b + a);
  }
  console.log('restored search string: blocked out of 6', blocked);
});

it.each([false, true])('enumerates unrelated replacements before any write (hashes=%s)', async hashes => {
  let accepted = 0;
  for (const a of 'abcd') for (const b of 'abcd') for (const c of 'abcd') for (const d of 'abcd') {
    if (new Set([a, b, c, d]).size !== 4) continue;
    const point = proposal(a + b, c, '');
    const original = a + b + ' ' + c;
    const text = a + d + b + ' ' + c;
    const proposalHashes = hashes ? { 'docs/a.md': [digest(original), digest(c + ' ' + c)] } : undefined;
    await fs.writeFile(file, text);
    try {
      await resumeProposal({ ...point, proposalHashes }, options);
      accepted++;
    } catch (error) {
      expect(String(error)).toContain('Scoped edits failed');
    }
    expect(await fs.readFile(file, 'utf8')).toBe(text);
  }
  console.log('unrelated replacements accepted out of 24', accepted);
  expect(accepted).toBe(0);
});

it.each(['missing', 'outside', 'incomplete', 'malformed', 'mismatch', 'repeated', 'bad transition', 'bad count'])(
  'preflights the second fingerprinted target before writing the first (%s)', async failure => {
    const point = proposal('old', 'new');
    const second = failure === 'outside' ? 'other.md' : 'docs/b.md';
    const target = path.join(repo, second);
    const edit = { ...point.contract.edits[0]!, path: second };
    point.contract.edits.push(edit);
    await fs.writeFile(file, 'old');
    if (failure !== 'missing') await fs.writeFile(target, 'old');
    const states = [digest('old'), digest('new')];
    const other = [...states];
    if (failure === 'incomplete') other.pop();
    if (failure === 'malformed') other[1] = 'invalid';
    if (failure === 'mismatch') other[0] = digest('different');
    if (failure === 'repeated') other[1] = digest('old');
    if (failure === 'bad transition') other[1] = digest('wrong');
    if (failure === 'bad count') edit.expectedOccurrences = 2;
    const proposalHashes = { 'docs/a.md': states, [second]: other };
    const writes = vi.spyOn(fs, 'writeFile');
    await expect(resumeProposal({ ...point, proposalHashes }, options)).rejects.toThrow(second);
    expect(writes.mock.calls.filter(([name]) => name === file || name === target)).toEqual([]);
  },
);
