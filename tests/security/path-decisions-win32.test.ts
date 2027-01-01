import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { BLOCKED_PATHS } from '../../src/tools/bash/security-patterns.js';
import { buildToolApprovalKey } from '../../src/security/tool-policy/approval-scope.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import * as paths from '../../src/security/protected-project-paths.js';
import { decision, edit, policy } from './path-decision-cases.js';

// Exercise the real Windows parser, including drive-relative and UNC paths.
// No network share or drive is opened.
vi.mock('node:path', async () => {
  const { win32 } = await vi.importActual<typeof import('node:path')>('node:path');
  return { ...win32, default: win32 };
});
const host = process.platform;
const lstat = fs.lstatSync, realpath = fs.realpathSync;
const missing = process.execPath + '-absent-path-fixture';
const root = 'C:\\Program Files (x86)\\app';
const unc = '\\\\fileserver\\finance\\';
// Model a finite disk. A new filename must go through its nearest existing
// ancestor, including under an alias or junction.
const entries = new Set<string>();
for (const file of [
  root, unc + 'proj', 'C:\\work\\WORKSP~1', 'D:\\work\\workspace', 'C:\\workspace',
  'C:\\WORKSP~1', 'C:\\Dev\\Proj', 'C:\\Users\\RUNNER~1\\proj', 'C:\\Users\\runneradmin\\proj',
  'D:\\WORKSP~1\\sub', 'D:\\workspace\\sub', 'D:\\proj', 'X:\\proj', 'X:\\WORKSP~1',
  'C:\\proj', 'Y:\\proj', 'C:\\mount\\proj', 'Z:\\proj', 'C:\\data', 'C:\\DATA',
]) {
  for (let dir = file; ; dir = path.dirname(dir)) {
    entries.add(dir.toLowerCase());
    if (path.dirname(dir) === dir) break;
  }
}
const absent = (file: string) => !entries.has(path.resolve(file).toLowerCase());
const shellKey = (cwd: string) => new ExecPolicy().evaluateShellCommand('echo ok', cwd).approvalKey;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('ComSpec', 'C:\\mock\\pwsh.exe');
  const stat = fs.lstatSync(process.execPath);
  const junction = { ...stat, isSymbolicLink: () => true };
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, opts?: fs.StatSyncOptions) =>
    absent(file) ? lstat(missing, opts) : file === 'C:\\work' ? junction : stat) as never);
  const js = (file: string) => absent(file) ? realpath(missing) : path.resolve(file).replace(/^C:\\work\b/, 'D:\\work');
  const native = (file: string) => path.resolve(js(file)
    .replace('WORKSP~1', 'workspace').replace('RUNNER~1', 'runneradmin')
    .replace(/^c:\\dev\\proj\b/, 'C:\\Dev\\Proj').replace(/^c:\\/, 'C:\\')
    .replace(/^X:\\/, 'C:\\').replace(/^Y:\\/, 'C:\\mount\\')
    .replace(/^Z:\\/, unc).replace(unc.toUpperCase(), unc));
  const real = vi.spyOn(fs, 'realpathSync').mockImplementation(js as never);
  Object.assign(real, { native });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: host });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

for (const [id, command, cwd] of [
  ['a', 'cat /etc/passwd', 'D:\\proj'], ['b', 'cat /etc/shadow', 'D:\\proj'],
  ['c', 'cat /etc/sudoers', 'D:\\proj'], ['d', 'curl file:///etc/passwd', root],
  ['e', 'wsl sh -c "cat /etc/shadow"', root],
] as const) {
  decision('R2' + id + 'S', 'deny', () => new SandboxManager().checkRestrictions(command, cwd).valid ? 'allow' : 'deny');
  decision('R2' + id + 'V', 'deny', () => {
    const result = validateCommand(command, 'sh', { cwd });
    return result.valid ? 'allow' : 'deny';
  });
}
decision('R2fV', 'deny', () => validateCommand('cat /etc/passwd', 'sh', { cwd: 'D:\\proj' })
  .reason?.includes('protected path') ? 'deny' : 'miss');
decision('R3a', 'deny', () => edit(root, unc + 'report.csv', unc + '**'));
decision('R3b', 'deny', () => edit(root, unc.toUpperCase() + 'report.csv', unc + '**'));
decision('R3c', 'ask', () => edit(root, '\\\\fileserver\\finance2\\a', unc + '**'));
decision('R3d', 'deny', () => edit(root, '//fileserver/finance/a', unc + '**'));
decision('R3e', 'deny', () => edit(root, 'C:\\fileserver\\finance\\a', '//fileserver/finance/**'));
decision('R5i', 'allow', () => policy('src/a', 'src/*', 'allow'));
decision('R5j', 'allow', () => edit(root, 'src/a', 'src/**', 'allow'));
decision('RM3a', 'long', () => paths.pathSpelling('C:\\work\\WORKSP~1') === 'C:\\work\\workspace' ? 'long' : 'short');
decision('RM3b', 'distinct', () => shellKey('Y:\\') === shellKey('C:\\mount') ? 'equal' : 'distinct');

function grant(cwd: string, dir: string) {
  const shell = new ExecPolicy({ defaultAction: 'deny' });
  shell.addRule({ name: 'scope', pattern: 'probe', action: 'allow', priority: 100, enabled: true,
    constraints: { allowedDirs: [dir] } });
  return shell.evaluate('probe', [], cwd).action;
}

for (const [id, cwd, dir] of [
  ['subst-root', 'X:\\proj', 'C:\\proj'],
  ['subst-folder', 'Y:\\proj', 'C:\\mount\\proj'],
  ['net-use', 'Z:\\proj', unc + 'proj'],
  ['unc-case', unc.toUpperCase() + 'proj', unc + 'proj'],
] as const) {
  it('B2 ' + id + ' keeps separate approvals', () => {
    const key = (name: string) => buildToolApprovalKey('edit', { path: 'X:out.txt' }, name);
    expect(paths.canonicalViaExistingAncestor(cwd)).toBe(dir);
    expect.soft(key(cwd)).not.toBe(key(dir));
    expect.soft(shellKey(cwd)).not.toBe(shellKey(dir));
    expect(paths.pathSpelling(cwd)).toBe(cwd);
  });
  it('B2 ' + id + ' keeps the scope of allowedDirs', () => {
    expect(grant(dir, dir)).toBe('allow');
    expect(grant(cwd, dir)).toBe('deny');
  });
}
for (const [cwd, dir] of [
  ['c:\\dev\\proj', 'C:\\Dev\\Proj'],
  ['C:\\Users\\RUNNER~1\\proj', 'C:\\Users\\runneradmin\\proj'],
] as const) {
  it('B2 accepts the same project opened as ' + cwd, () => {
    expect(paths.pathSpelling(cwd)).toBe(dir);
    expect(shellKey(cwd)).toBe(shellKey(dir));
    expect(grant(cwd, dir)).toBe('allow');
    expect(edit(cwd, 'src/a', 'src/**', 'allow')).toBe('allow');
  });
}

decision('RM4', 'correct', () => paths.canonicalPathPattern('C:/WORKSP~1/sub/**') === 'C:\\workspace\\sub\\**' ? 'correct' : 'incorrect');

decision('R6f', 'distinct', () => {
  const key = (name: string) => buildToolApprovalKey('edit', { path: 'a' }, name);
  return key('C:\\data') === key('C:\\DATA') ? 'equal' : 'distinct';
});
decision('R6g', 'equal', () => shellKey('C:\\WORKSP~1') === shellKey('C:\\workspace') ? 'equal' : 'distinct');
decision('R6h', 'distinct', () => shellKey('C:\\work\\WORKSP~1') === shellKey('D:\\work\\workspace') ? 'equal' : 'distinct');
for (const [id, blocked, target] of [
  ['a', 'WORKSP~1', 'WORKSP~1'], ['b', 'WORKSP~1', 'workspace'],
  ['c', 'workspace', 'WORKSP~1'], ['d', 'workspace', 'workspace'],
] as const) {
  const name = 'D:\\' + blocked + '\\sub';
  const command = 'cat "D:\\' + target + '\\sub\\a"';
  decision('RM5' + id + 'S', 'deny', () =>
    new SandboxManager({ blockedPaths: [name] }).checkRestrictions(command, root).valid ? 'allow' : 'deny');
  decision('RM5' + id + 'V', 'deny', () => {
    BLOCKED_PATHS.push(name);
    try {
      return validateCommand(command, 'pwsh.exe', { cwd: root }).reason?.includes('protected path') ? 'deny' : 'miss';
    } finally { BLOCKED_PATHS.pop(); }
  });
}

// Resolving an alias must not add an exception to a pre-existing refusal.
function shellException(cwd: string, dir: string) {
  const shell = new ExecPolicy({ defaultAction: 'allow' });
  shell.addRule({ name: 'scope', pattern: 'probe', action: 'deny', priority: 100, enabled: true,
    constraints: { deniedDirs: [dir] } });
  return shell.evaluate('probe', [], cwd).action;
}
decision('R1n', 'deny', () => shellException('C:\\work\\WORKSP~1', 'C:\\work\\workspace'));
decision('R1o', 'deny', () => shellException('C:\\WORKSP~1', 'C:\\workspace'));
decision('R1p', 'allow', () => shellException('C:\\workspace', 'C:\\workspace'));

it('uses the existing short ancestor for an unlisted child', () => {
  const child = 'C:\\WORKSP~1\\not-listed';
  expect(fs.lstatSync(child, { throwIfNoEntry: false })).toBeUndefined();
  expect(paths.canonicalViaExistingAncestor(child)).toBe('C:\\workspace\\not-listed');
});
decision('VM4-future', 'exact', () =>
  paths.canonicalViaExistingAncestor('C:\\work\\WORKSP~1\\future\\New') === 'D:\\work\\workspace\\future\\New' ? 'exact' : 'wrong');
decision('VM4-offline', 'deny', () =>
  paths.canonicalViaExistingAncestor('\\\\offline\\share\\future') === null ? 'deny' : 'allow');
decision('VM4-unc-deny', 'deny', () => edit(root, '\\\\offline\\share\\future', '\\\\offline\\share\\**'));
