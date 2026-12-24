import fs from 'node:fs';
import { expect, it } from 'vitest';
import { calls, checkLaunchers, checkReview, fingerprint, inventory, updateCommand, type Review } from '../../scripts/launch-inventory.js';

it('detects new raw model, peer, catalogue and search transports in core and Cowork', () => {
  const reviews = new Map<string, Review>();
  const actual = [...inventory('src', reviews), ...inventory('cowork/src/main', reviews)].sort();
  const reviewed = fs.readFileSync('tests/security/network-inventory.md', 'utf8').trim().split('\n');
  const hint = 'Review the calls and classifications, then run ' + updateCommand;
  expect(actual, hint).toEqual(reviewed);
  expect(checkLaunchers(reviews), hint).toEqual([]);
});

it('recognizes direct, injected and aliased requests', () => {
  expect(calls('new.ts', `import { get as list } from 'node:https';
    const send = globalThis.fetch; send(url); list(url); axios.post(url); new WebSocket(url);
    (options.fetchImpl ?? fetch)(url); fetch(url)`)).toHaveLength(6);
});

it('sees namespace imports, default aliases and model SDK entry points', () => {
  expect(calls('new.ts', `import * as netClient from 'node:https';
    import httpClient from 'axios'; import { OpenAI as Vendor } from 'openai';
    netClient.request(url); httpClient.get(url); new Vendor({}); completeSimple(model, messages);
    piSession.prompt(message);`)).toHaveLength(5);
});

it('sees require, dynamic imports, selected clients and destructuring', () => {
  expect(calls('new.ts', `
    const secure = require('https'), plain = await import('node:http');
    const transport = flag ? secure : plain;
    const { request: read } = require('http');
    secure.request(url); plain.get(url); transport.request(url); read(url);
  `)).toEqual(['plain.get', 'read', 'secure.request', 'transport.request']);
});

it('counts launcher checks separately from browsers, process launches and download helpers', () => {
  expect(calls('new.ts', `checkAutomaticNetwork('download'); openModule.default(url);
    shell.openExternal(url); new Stagehand(options); resolveYtdlp(deps); spawn(program, args);`))
    .toEqual(['Stagehand', 'checkAutomaticNetwork', 'openModule.default', 'resolveYtdlp', 'shell.openExternal', 'spawn']);
});

it('tracks imported, injected, promisified and destructured process launchers', () => {
  expect(calls('new.ts', `import { spawn as start } from 'node:child_process';
    import * as shell from 'child_process';
    const { exec: run } = await import('child_process');
    const invoke = promisify(shell.execFile);
    start(cmd); shell.fork(path); run(cmd); invoke(cmd); this.spawnImpl('ssh', args);`))
    .toEqual(['invoke', 'run', 'shell.fork', 'start', 'this.spawnImpl']);
});

it('rejects new calls, removed or late guards, replaced commands and unjustified classifications', () => {
  function inspect(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    return review;
  }
  const guard = "checkAutomaticNetwork('download');";
  const run = 'spawn(program, args);';
  const original = inspect(guard + run);
  const approved = fingerprint(original) + ' spawn=R-checkAutomaticNetwork';
  expect(checkReview(original, approved)).toBeUndefined();
  expect(checkReview(original, undefined)).toBeTruthy();
  expect(checkReview(original, fingerprint(original) + ' spawn=P-')).toBeTruthy();
  for (const changed of [run, run + guard, guard + run + run, guard + 'spawn(other, args);']) {
    expect(checkReview(inspect(changed), approved)).toBeTruthy();
  }
});

it('requires a prior guard in the launching function even with a refreshed fingerprint', () => {
  for (const code of [
    'function a(){ checkAutomaticNetwork("a"); } function b(){ spawn(cmd); }',
    'function b(){ spawn(cmd); checkAutomaticNetwork("b"); }',
    'function b(){ if (flag) { checkAutomaticNetwork("b"); } spawn(cmd); }',
    'function b(){ checkAutomaticNetwork("b"); spawn(cmd); } function c(){ spawn(cmd); }',
  ]) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    expect(checkReview(review, fingerprint(review) + ' spawn=R-checkAutomaticNetwork'.repeat(review.sites.length)), code).toBeTruthy();
  }
});

it('ignores comments, timing, buffer and unrelated else changes but keeps the command and refusal', () => {
  function hash(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    return fingerprint(review);
  }
  const code = 'if (isLocalOnly()) return false; else log(1); spawn("tool", args, { timeout: 1, maxBuffer: 2 });';
  for (const edit of [code.replace('args', '/* comment */ args'), code.replace('timeout: 1,', ''),
    code.replace('maxBuffer: 2', 'maxBuffer: 10'), code.replace('log(1)', 'log(2)')]) {
    expect(hash(edit), edit).toEqual(hash(code));
  }
  for (const edit of [code.replace('tool', 'other'), code.replace('return false', 'log(false)'),
    code.replace('isLocalOnly()', '!isLocalOnly()'), code.replace('args', 'otherArgs')]) {
    expect(hash(edit), edit).not.toEqual(hash(code));
  }
});

it('binds the decision to the guard branch and keeps inline argument checks local to their call', () => {
  function inspect(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    return review;
  }
  const action = 'checkAutomaticNetwork("remote"); spawn(cmd);';
  const original = inspect('if (remote) { ' + action + ' }');
  const moved = inspect('if (!remote) { ' + action + ' }');
  expect(fingerprint(moved)).not.toBe(fingerprint(original));
  const two = inspect("spawn('git', withGitSafety(args)); spawn('git', args);");
  expect(checkReview(two, fingerprint(two) + ' spawn=R-withGitSafety spawn=R-withGitSafety')).toBeTruthy();
});

it.each(['', '{}'])('reviews a single conditional check consistently with braces "%s"', braces => {
  function issue(condition: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    const check = 'checkRequestAddress(url);';
    calls('new.ts', `if (${condition}) ${braces ? '{ ' + check + ' }' : check} spawn(command, args);`, review);
    return checkReview(review, fingerprint(review) + ' spawn=R-checkRequestAddress');
  }
  expect(issue("command === 'curl'")).toBeUndefined();
  expect(issue('flag')).toBeTruthy();
});

it('does not count a refusal swallowed as null as launcher protection', () => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', 'try { checkAutomaticNetwork("audit"); return execSync(cmd); } catch { return null; }', review);
  expect(checkReview(review, fingerprint(review) + ' execSync=R-checkAutomaticNetwork')).toBeTruthy();
});

it.each([
  'cowork/src/main/sandbox/lima-bridge.ts',
  'src/agent/research-script-job-runner.ts',
  'src/templates/project-scaffolding.ts',
])('requires the remote check at the first mixed launcher in %s', file => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls(file, fs.readFileSync(file, 'utf8'), review);
  expect(review.checks[0]?.has('checkAutomaticNetwork')).toBe(true);
  const row = fs.readFileSync('tests/security/launch-reviews.md', 'utf8').split('\n').find(line => line.startsWith(file + ' '));
  expect(row?.split(' ')[2]).toBe(review.sites[0] + '=R-checkAutomaticNetwork');
});
