import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { expect, it, vi } from 'vitest';
import { calls, checkLaunchers, checkModules, checkReview, fingerprint, inventory, updateCommand, type Review } from '../../scripts/launch-inventory.js';

it('detects new raw model, peer, catalogue and search transports in core and Cowork', () => {
  const reviews = new Map<string, Review>();
  const imports = new Set<string>();
  const actual = [...inventory('src', reviews, imports), ...inventory('cowork/src/main', reviews, imports)].sort();
  const reviewed = fs.readFileSync('tests/security/network-inventory.md', 'utf8').trim().split('\n');
  const hint = 'Review the calls and classifications, then run ' + updateCommand;
  expect(actual, hint).toEqual(reviewed);
  expect(checkModules(imports), hint).toEqual([]);
  expect(checkLaunchers(reviews), hint).toEqual([]);
}, 60_000);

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

it('keeps bounded commands and their aliases in launcher review', () => {
  expect(calls('new.ts', `import { spawnTimed as start } from '../utils/child-timeout.js';
    start(file); spawnTimed(file); runWindowsCommandSync(file, args, options);`))
    .toEqual(['runWindowsCommandSync', 'spawnTimed', 'start']);
});

it.each([
  "if (isLocalOnly() === false) checkAutomaticNetwork('download'); spawn('curl', [url]);",
  "if (1 === 2) checkAutomaticNetwork('download'); spawn('curl', [url]);",
  "if (isDryRun()) checkAutomaticNetwork('download'); spawn('curl', [url]);",
  "if (mode === 'local') checkAutomaticNetwork('download'); spawn('curl', [url]);",
  "if (command === 'other') checkRequestAddress(url); spawn('curl', [url]);",
  'if (label) checkAutomaticNetwork(label); spawn(cmd);',
  'xai.beginLogin(); spawn(cmd);',
  'const p = xai.beginLogin(); spawn(cmd);',
  "checkRequestAddress('http://127.0.0.1:8080'); spawn('curl', [url]);",
  "assertAddressAllowed(undefined, 'http://127.0.0.1:8080', 'probe'); spawn('curl', [url]);",
  "spawn('curl', [url], checkRequestAddress('http://127.0.0.1:8080'));",
  "checkGitNetwork('status'); spawn('git', ['push', 'origin', 'main']);",
  "withGitSafety(['status']); spawn('git', ['push', 'origin', 'main']);",
  "const ignored = withGitSafety(['status']); spawn('git', args);",
  "safeGitCommand('git status'); execSync('git push origin main');",
  "const local = 'localhost'; if (isLocalOnly() && !isLoopbackHostOrAddress(local)) return; spawn('ssh', [remoteHost]);",
  "if (!isLoopbackHostOrAddress(config.localHost)) return; spawn('curl', [remoteUrl]);",
])('never infers a certificate from a neighbouring call in %s', code => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', code, review);
  expect(review.sites).toHaveLength(1);
  expect(review.checks[0]?.size).toBe(0);
});

it.each(['curl https://example.com', 'npm view prettier', '  npx prettier --version'])(
  'invalidates the formatter review when the local table adds %s', check => {
    const file = 'src/tools/code-formatter.ts';
    const original = fs.readFileSync(file, 'utf8');
    const changed = original.replace('prettier: { check:', "remote: { check: '" + check + "' }, prettier: { check:");
    function inspect(source: string) {
      const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
      calls(file, source, review);
      return review;
    }
    const before = inspect(original);
    const after = inspect(changed);
    expect(after.sites).toEqual(before.sites);
    expect(fingerprint(after)).not.toBe(fingerprint(before));
    const row = ledgerRow(file);
    expect(checkReview(before, row)).toBeUndefined();
    expect(checkReview(after, row)).toMatch(/review changed/);
  },
);

it('rejects new calls, removed or late guards, replaced commands and unjustified classifications', () => {
  function inspect(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    return review;
  }
  const guard = "checkAutomaticNetwork('download');";
  const run = 'spawn(program, args);';
  const original = inspect(guard + run);
  const decision = 'spawn=controlled | Network refusal throws before the synchronous spawn.';
  const approved = fingerprint(original, decision) + ' ' + decision;
  expect(original.checks[0]?.size).toBe(0);
  expect(checkReview(original, approved)).toBeUndefined();
  expect(original.checks[0]).toEqual(new Set(['controlled']));
  for (const edit of [decision.replace('controlled', 'local'), decision.replace('throws', 'returns'),
    'spawn=controlled', 'spawn=local | ', 'spawn=controlled | reason | extra', 'spawn=U | reason']) {
    expect(checkReview(original, approved.replace(decision, edit)), edit).toBeTruthy();
    expect(original.checks[0]?.size).toBe(0);
  }
  for (const invalid of ['spawn=controlled', 'spawn=local | ', 'spawn=U | reason', 'spawn=controlled | a | b']) {
    expect(checkReview(original, fingerprint(original, invalid) + ' ' + invalid), invalid).toBeTruthy();
  }
  expect(checkReview(original, undefined)).toBeTruthy();
  expect(checkReview(original, fingerprint(original) + ' spawn=P-')).toBeTruthy();
  for (const changed of [run, run + guard, guard + run + run, guard + 'spawn(other, args);']) {
    expect(checkReview(inspect(changed), approved)).toBeTruthy();
  }
});

it('never promotes a guard name with a refreshed source fingerprint', () => {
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

it('covers the entire source, including timing, buffer and sibling branches', () => {
  function hash(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    return fingerprint(review);
  }
  const code = 'if (isLocalOnly()) return false; else log(1); spawn("tool", args, { timeout: 1, maxBuffer: 2 });';
  for (const edit of [code.replace('args', '/* comment */ args'), code.replace('timeout: 1,', ''),
    code.replace('maxBuffer: 2', 'maxBuffer: 10'), code.replace('log(1)', 'log(2)'),
    code.replace('tool', 'other'), code.replace('return false', 'log(false)'),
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
  expect(issue("command === 'curl'")).toBeTruthy();
  expect(issue('flag')).toBeTruthy();
});

it('does not count a refusal swallowed as null as launcher protection', () => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', 'try { checkAutomaticNetwork("audit"); return execSync(cmd); } catch { return null; }', review);
  expect(checkReview(review, fingerprint(review) + ' execSync=R-checkAutomaticNetwork')).toBeTruthy();
});

it.each([
  'if (isLocalOnly({})) return; spawn(cmd);',
  'if (isLocalOnly(deps.env)) return; spawn(cmd);',
  "spawn(cmd, isLocalOnly({}) ? ['--offline'] : []);",
  "spawn(cmd, isLocalOnly() ? ['--offline'] : []);",
  "spawn(cmd, isLocalOnly() ? [] : ['--offline']);",
  "spawn('curl', [url], { stdio: isLocalOnly() ? 'pipe' : 'inherit' });",
  "spawn('curl', [url], { timeout: isLocalOnly() ? 1000 : 2000 });",
  "spawn('curl', [url], { maxBuffer: isLocalOnly() ? 1024 : 2048 });",
  '(isLocalOnly() ? spawn : noop)(cmd);',
  "spawn('curl', [false && (isLocalOnly() ? '--offline' : '')]);",
  "spawn('curl', flag ? [url] : [isLocalOnly() ? '--offline' : url]);",
  "spawn(outerCmd, [helper(spawn(innerCmd, isLocalOnly() ? ['--offline'] : []))]);",
  'if (isLocalOnly()) log(); spawn(cmd);',
  'if (isLocalOnly()) { spawn(cmd); return; }',
  'if (!isLocalOnly()) return; spawn(cmd);',
  'if (isLocalOnly() && flag) return; spawn(cmd);',
  'if (isLocalOnly() || spawn(cmd)) return;',
  'spawn(cmd, isLocalOnly());',
  'if (!isLoopbackHostOrAddress()) return; spawn(cmd);',
  "if (!isLoopbackHostOrAddress('localhost')) return; spawn(cmd);",
  'if (!isLoopbackHostOrAddress(host, other)) return; spawn(cmd);',
  'if (isLoopbackHostOrAddress(host)) return; spawn(cmd);',
  'if (!isLoopbackHostOrAddress(host)) { log(); } spawn(cmd);',
  'if (flag && !isLoopbackHostOrAddress(host)) return; spawn(cmd);',
  'if (isLocalOnly() && isLoopbackHostOrAddress(host)) throw err; spawn(cmd);',
  'if (isLocalOnly() && !isLoopbackHostOrAddress(host)) { return spawn(cmd); }',
])('does not certify a local-only predicate without a blocking refusal in %s', code => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', code, review);
  expect(review.sites.length).toBeGreaterThan(0);
  for (const checks of review.checks) expect(checks.size).toBe(0);
  const reason = code.includes('isLoopbackHostOrAddress') ? 'isLoopbackHostOrAddress' : 'isLocalOnly';
  const row = [fingerprint(review), ...review.sites.map(name => name + '=R-' + reason)].join(' ');
  expect(checkReview(review, row)).toMatch(/missing status/);
});

it.each([
  ['if (isLocalOnly()) return; spawn(cmd);', 'isLocalOnly'],
  ['if (isLocalOnly() || isLocalOnly(env)) { log(); throw err; } spawn(cmd);', 'isLocalOnly'],
  ['if (!isLoopbackHostOrAddress(host)) throw err; spawn(cmd);', 'isLoopbackHostOrAddress'],
  ['if (isLocalOnly() && !isLoopbackHostOrAddress(host)) return; spawn(cmd);', 'isLoopbackHostOrAddress'],
])('does not turn a plausible refusal into a review in %s', (code, guard) => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', code, review);
  expect(checkReview(review, fingerprint(review) + ' spawn=R-' + guard)).toBeTruthy();
  expect(review.checks[0]?.size).toBe(0);
});

function ledgerRow(file: string) {
  return fs.readFileSync('tests/security/launch-reviews.md', 'utf8')
    .split(/\r?\n/).find(line => line.startsWith(file + ' '))!.slice(file.length + 1);
}

it('only publishes explicit certificates for the exact file and reviewed inputs', () => {
  const file = 'src/tools/code-formatter.ts';
  const original = fs.readFileSync(file, 'utf8');
  const row = ledgerRow(file);
  function inspect(code: string, path = file) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls(path, code, review);
    expect(review.checks.every(checks => !checks.size)).toBe(true);
    const issue = checkReview(review, row);
    if (issue) expect(review.checks.every(checks => !checks.size)).toBe(true);
    return { issue, checks: review.checks.map(checks => checks.has('controlled')) };
  }
  expect(inspect(original)).toEqual({ issue: undefined, checks: [true, false, true] });
  expect(inspect(original.replace(/\r?\n/g, '\r\n')).issue).toBeUndefined();
  expect(inspect(original, 'new.ts').issue).toBeTruthy();
  const spread = "...(isLocalOnly() ? ['--offline'] : [])";
  for (const replacement of [
    "...(isLocalOnly() ? [] : ['--offline'])", "...(isLocalOnly() ? ['--quiet'] : [])",
    "flag && (isLocalOnly() ? '--offline' : '')", "'prettier', " + spread,
  ]) expect(inspect(original.replace(spread, replacement)).issue, replacement).toBeTruthy();
  for (const code of [
    original.replace("spawnSync('npx'", "spawnSync('other'"),
    original.replace("'npx --offline '", "'npx '"),
    original.replace('function checkFormatters()', 'function checkFormatters(check)'),
    original.replace('../providers/model-egress.js', './other.js'),
    `function formatJavaScript() { spawn(outer, spawnSync('npx', [${spread}, 'prettier'])); }`,
  ]) expect(inspect(code).issue).toBeTruthy();

  const read = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('export const isLocalOnly = () => false;');
  try {
    expect(inspect(original).issue).toMatch(/review changed/);
    expect(read).toHaveBeenCalledWith('src/providers/model-egress.ts', 'utf8');
  } finally { read.mockRestore(); }
});

it.each([
  'cowork/src/main/sandbox/lima-bridge.ts',
  'src/agent/research-script-job-runner.ts',
  'src/templates/project-scaffolding.ts',
])('keeps the mixed launcher in %s unverified even with a historical note', file => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls(file, fs.readFileSync(file, 'utf8'), review);
  expect(checkReview(review, ledgerRow(file))).toBeUndefined();
  expect(review.checks[0]?.size).toBe(0);
});

it('requires explicit review of each new host call even in a previously reviewed module', () => {
  function inspect(code: string) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('src/example.ts', code, review);
    return review;
  }
  const base = 'function run() { assertHostLaunch(); spawn(cmd); }';
  const note = 'spawn=U:P-command+assertHostLaunch';
  const approved = fingerprint(inspect(base), note) + ' ' + note;
  expect(checkReview(inspect(base), approved)).toBeUndefined();
  expect(checkReview(inspect(base), approved.replace('+assertHostLaunch', ''))).toBeTruthy();
  for (const extra of [
    "import { fork as start } from 'child_process'; start(script);",
    "start(cmd); import { exec as start } from 'node:child_process';",
    "const invoke = require('cross-spawn'); invoke(program);",
    "import { integrationCommand as invoke } from './host-command.js'; invoke(cmd);",
    "const proc = require('node:child_process'); proc['exec'](command);",
    "const { spawn: runIt } = await import('child_process'); (runIt as Launcher)(cmd);",
    "import { Worker as Task } from 'node:worker_threads'; new Task(script);",
    "import { spawnHook as hook } from './hooks/hook-process.js'; hook(cmd);",
    "const start = deps.run ?? (spawnSync as Launcher); start(cmd);",
    "promisify(execFile)(program, args);", "this.spawnFn(cmd);", "runtime.spawn(cmd);",
  ]) {
    const fresh = inspect(extra);
    expect(fresh.sites, extra).toHaveLength(1);
    expect(checkReview(fresh, undefined), extra).toBeTruthy();
    expect(checkReview(inspect(base + extra), approved), extra).toBeTruthy();
  }
  for (const change of ['spawn(cmd);', 'spawn(cmd); assertHostLaunch();', 'function other(){ assertHostLaunch(); } spawn(cmd);']) {
    const review = inspect(change);
    expect(checkReview(review, approved)).toBeTruthy();
  }
  const gate = 'const refusal = importedHostRefusal(); if (refusal) return refusal; spawn(cmd);';
  expect(fingerprint(inspect(gate))).not.toBe(fingerprint(inspect(gate.replace('return refusal', 'log(refusal)'))));
});

it.each([
  "import { StdioClientTransport as Stdio } from '@modelcontextprotocol/sdk/client/stdio.js'; new Stdio(opts);",
  "const { StdioClientTransport: C } = await import('@modelcontextprotocol/sdk/client/stdio'); new C(opts);",
  "const sdk = require('@modelcontextprotocol/sdk/client/stdio.js'); new sdk.StdioClientTransport(opts);",
  "const open = (await import('open')).default; open(url);",
  "const run = (await import('cross-spawn')).default; run.sync(file);",
  "const run = (await import('execa')).default; run(file);",
  "import('node:child_process').then(({exec: run}) => run(cmd));",
  "const [cp] = await Promise.all([import('child_process')]); cp.exec(cmd);",
  "import { createRequire as factory } from 'node:module'; const load = factory(import.meta.url); load('node:child_process').exec(cmd);",
  "const api = process.getBuiltinModule('child_' + 'process'); api.fork(script);",
  "import { execFile as start } from 'child_process'; class A {constructor(private job = start) {} run(){this.job(cmd);} }",
  "import { spawn as start } from 'child_process'; const helpers = { runChild: start }; helpers.runChild(cmd);",
  "const load = require; const api = load('node:child_process'); api.exec(cmd);",
  "const { default: api } = await import('child_process'); api.exec(cmd);",
  "const run = await import('child_process').then(cp => cp.spawn); run(cmd);",
  "import { spawn as invoke } from 'child_process'; const helpers = { invoke }; helpers.invoke(cmd);",
  "import pty = require('node-pty'); pty.spawn(cmd);",
  "import { $ as run } from 'execa'; run`tool`;",
  "const {chromium: browser} = await import('playwright'); browser.launch(opts);",
  "const { createWorker: start } = require('tesseract.js'); start();",
  'options.spawnFn(cmd);', 'deps.spawnFn(cmd);', 'this.spawnProcess(cmd);', 'this.execFileImpl(cmd);',
])('requires a decision for each indirect process launch in %s', code => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('src/new.ts', code, review);
  expect(review.sites).toHaveLength(1);
  expect(checkLaunchers(new Map([['src/new.ts', review]]))).toContain('src/new.ts missing review');
  for (const reason of ['P-command', 'P-worker', 'L-os']) {
    const row = fingerprint(review) + ' ' + review.sites[0] + '=' + reason;
    expect(checkReview(review, row)).toBeTruthy();
    expect(checkReview(review, fingerprint(review) + ' ' + review.sites[0] + '=U')).toBeTruthy();
    expect(checkReview(review, row + '+assertHostLaunch')).toBeTruthy();
  }
});

it('requires explicit review of new dependencies, SDK bindings and nonliteral loads', () => {
  const imports = new Set<string>();
  calls('src/new.ts', "import { start } from 'future-sdk'; import { other } from 'open'; import(engine);", undefined, imports);
  expect(checkModules(imports)).toEqual(expect.arrayContaining([
    'unreviewed module future-sdk', 'unreviewed dynamic src/new.ts import(engine)',
    "unreviewed api src/new.ts import { other } from 'open';",
  ]));
});

it('does not accept an ignored denial or a conditional assertion as a host guard', () => {
  for (const prefix of [
    'importedHostRefusal();', 'if (importedHostRefusal()) log();',
    'const refusal = importedHostRefusal(); if (refusal) log(refusal);',
    'if (mode === "debug") { assertHostLaunch(); }',
    'if (mode === "debug") assertHostLaunch();', 'try { assertHostLaunch(); } catch {}',
  ]) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', prefix + 'spawn(cmd);', review);
    expect(review.checks[0]?.size, prefix).toBe(0);
  }
});

it('does not extend a try guard to launches reached on refusal', () => {
  for (const code of [
    'try { assertHostLaunch(); } catch { return; } finally { spawn(cmd); }',
    'try { assertHostLaunch(); } finally { spawn(cmd); }',
    'try { assertHostLaunch(); } catch { spawn(cmd); return; }',
    'try { if (importedHostRefusal()) return; } catch { throw err; } finally { spawn(cmd); }',
  ]) {
    const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
    calls('new.ts', code, review);
    expect(review.checks[0]?.size, code).toBe(0);
  }
  const guarded: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', 'try { assertHostLaunch(); } catch { return; } finally { cleanup(); } spawn(cmd);', guarded);
  expect(guarded.checks[0]?.size).toBe(0);
});

it('reviews non-JavaScript helpers in both production roots as complete programs', () => {
  const files = ['src', 'cowork/src/main'].flatMap(root =>
    fs.readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(file => /\.(?:py|ps1|sh|bash|zsh|cmd|bat|cs|rs|go|c|cpp|swift|rb|pl|vbs|java|lua)$/i.test(file))
      .map(file => path.join(root, file)));
  const actual = Object.fromEntries(files.map(file => [
    file.split(path.sep).join('/'),
    createHash('sha256').update(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex'),
  ]));
  expect(actual).toEqual({
    // Cowork transcription worker (Whisper, JSON lines on stdin/stdout)
    'cowork/src/main/voice/transcribe-worker.py': '57025a49ca768861d8c44b8f611832600ad9db93da8543e466d3a1f1bb79612b',
    // Native desktop bridge
    'src/desktop-automation/CodeBuddyDesktopBridge.cs': '84bb0cf2356e3b4d379247dc7dd271f5fdbeac57aaeb6ea45807357c18bfdd00',
    // Exec after broker setup
    'src/sandbox/protected-create-broker.py': '80cc42a9f6813d224c0d67ff55e0215225426201c4c57b0674d185d64291ee7b',
    // Exec under Landlock
    'src/security/landlock-confine.py': '7ba9b70cff7bae3e36953046402eb3830df95551a7628b2f56b7d91c448229b4',
    // Local OCR
    'src/tools/win-ocr.ps1': '3d1b564997e039a4d84a85144b2c5722449a6c4a2b58c574a7d04b3687a3854c',
  });
});

it.each([
  'try { assertHostLaunch(); } catch (err) { fail(err); } spawn(cmd);',
  'for (const x of list) if (importedHostRefusal()) return; spawn(cmd);',
  'for (const x in obj) if (importedHostRefusal()) continue; spawn(cmd);',
  'for (;;) if (importedHostRefusal()) continue; spawn(cmd);',
  'while (cond) if (importedHostRefusal()) return; spawn(cmd);',
  'do if (importedHostRefusal()) continue; while (cond); spawn(cmd);',
  'while (cond) try { assertHostLaunch(); } catch { return; } spawn(cmd);',
  'for (const x of list) try { assertHostLaunch(); } catch { return; } spawn(cmd);',
  'try { for (const x of []) if (importedHostRefusal()) return; spawn(cmd); } catch {}',
  'done: try { assertHostLaunch(); } catch { if (cond) break done; return; } spawn(cmd);',
  'done: { try { assertHostLaunch(); } catch { if (cond) break done; return; } } spawn(cmd);',
  'while (ok) { try { assertHostLaunch(); } catch { if (cond) continue; return; } spawn(cmd); }',
  'switch (mode) { case 1: if (importedHostRefusal()) return; } spawn(cmd);',
  'switch (mode) { case 1: try { assertHostLaunch(); } catch { return; } case 2: spawn(cmd); }',
  'switch (mode) { case 1: checkAutomaticNetwork("x"); case 2: spawn(cmd); }',
  'switch (mode) { case 1: checkAutomaticNetwork("x"); default: spawn(cmd); }',
  'assertHostLaunch?.(); spawn(cmd);',
  'checkAutomaticNetwork?.("x"); spawn(cmd);',
  'switch (mode) { default: checkAutomaticNetwork("x"); case 2: spawn(cmd); }',
  'if (cond) try { assertHostLaunch(); } catch { return; } else spawn(cmd);',
  'if (cond) try { checkAutomaticNetwork("x"); } catch { return; } spawn(cmd);',
  'if (mode === "remote") checkAutomaticNetwork("x"); else log(); spawn(cmd);',
  'flag && checkAutomaticNetwork("x"); spawn(cmd);',
  'flag && checkAutomaticNetwork("x") || log(); spawn(cmd);',
  'done: try { assertHostLaunch(); } finally { break done; } spawn(cmd);',
  'flag ? checkAutomaticNetwork("x") : spawn(cmd);',
  'try { assertHostLaunch(); } catch { fail(err); } finally { spawn(cmd); }',
])('does not certify a launch after conditional admission in %s', code => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', code, review);
  expect(review.checks[0]?.size).toBe(0);
});

it.each([
  'try { assertHostLaunch(); } catch (err) { return fail(err); } spawn(cmd);',
  'try { assertHostLaunch(); } catch (err) { throw err; } spawn(cmd);',
  'for (const x of list) { if (importedHostRefusal()) continue; spawn(x); }',
  'switch (mode) { case 1: try { assertHostLaunch(); } catch { return; } spawn(cmd); }',
  'if (cond) { checkAutomaticNetwork("x"); spawn(cmd); } else log();',
])('also leaves apparently effective guards unverified in %s', code => {
  const review: Review = { sites: [], checks: [], lines: [], evidence: [] };
  calls('new.ts', code, review);
  expect(review.checks[0]?.size).toBe(0);
});
