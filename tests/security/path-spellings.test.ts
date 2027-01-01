import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { matchGlob } from '../../src/utils/glob-utils.js';
import { exactPath, restrictionPath } from '../../src/security/path-comparison.js';
import * as paths from '../../src/security/protected-project-paths.js';
import { checkDeclarativePermission, explainDeclarativePermissionFromPermissions as explain } from '../../src/security/declarative-rules.js';
import { ExecPolicy, type PolicyRule as ShellRule } from '../../src/sandbox/execpolicy.js';
import { PolicyResolver } from '../../src/security/tool-policy/policy-resolver.js';
import { DEFAULT_POLICY_CONFIG, type PolicyAction } from '../../src/security/tool-policy/types.js';
import { findImportedScriptHits } from '../../src/tools/bash/imported-skill-guard.js';
import { sha256File } from '../../src/security/skill-executable-gate.js';
import { SandboxManager } from '../../src/security/sandbox.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { BLOCKED_PATHS } from '../../src/tools/bash/security-patterns.js';
import { createUserDataScope, hasUncoveredUserDataLinks, withUserDataScope } from '../../src/security/user-data-scope.js';
import { writeGuardRefusal } from '../../src/security/write-guard.js';
import { previewText, readForEdit } from '../../src/security/project-file.js';
import { analyzeShellCommand, projectRoots, refusedByRule } from '../../src/security/command-analysis.js';
import { armImplementationTestLock, disarmImplementationTestLock, matchesImplementationTestLock } from '../../src/security/implementation-test-lock.js';
import { projectMetadataReadOnlyPaths } from '../../src/sandbox/os-sandbox.js';
import { isUnsafeSandboxRoot, resolveLinkedGitReadOnlyRoots } from '../../src/security/native-sandbox.js';
import { TrustFolderManager } from '../../src/security/trust-folders.js';
import { pathBoundaryOf } from '../../src/security/permission-modes.js';
import { buildToolApprovalKey } from '../../src/security/tool-policy/approval-scope.js';
import { evaluateShellExecution } from '../../src/tools/bash/execution-policy.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';
import { validateWorkspaceRepo, readWorkspaceConfigForEdit } from '../../src/workspace/workspace-config.js';
import { fdInside, inspectAuditRoot, runConsolidatedSecurityAudit } from '../../src/security/consolidated-audit.js';
import { isConfinedTarget } from '../../src/agent/workspace-confine.js';

// The isolated Vitest HOME owns these fixtures. Use ordinary directories,
// not symlinks, to simulate Windows' two names for one filesystem entry.
const native = fs.realpathSync.native;
const host = process.platform;
let base: string, short: string, full: string;
const pair = () => [[short, full], [full, short]] as const;
const simulate = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });

beforeEach(() => {
  base = native(fs.mkdtempSync(path.join(os.homedir(), 'names-')));
  short = path.join(base, 'WORKSP~1');
  full = path.join(base, 'workspace-full-name');
  for (const root of [short, full]) {
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
    for (const name of ['AUTHEN~1', 'authentication']) fs.mkdirSync(path.join(root, 'src', name), { recursive: true });
  }
  vi.spyOn(fs.realpathSync, 'native').mockImplementation(((file: string) =>
    native(file).replace('WORKSP~1', 'workspace-full-name').replace('AUTHEN~1', 'authentication')) as never);
});

afterEach(() => {
  simulate(host);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('P1 compares macOS names without changing the returned suffix', () => {
  expect(restrictionPath('/CAFE\u0301/A', 'darwin').relativeTo('/café')).toBe('A');
  expect(paths.relativeInsideRoot('/café', '/CAFE\u0301/A', 'darwin')).toBeNull();
  expect(restrictionPath('/café', 'darwin').same('/CAFE\u0301')).toBe(true);
  expect(exactPath('/café', 'darwin').same('/CAFE\u0301')).toBe(false);
});

it('P2 limits case folding to Windows and macOS, NFC to macOS', () => {
  expect(restrictionPath('/CAFE\u0301/a', 'darwin').inside('/café')).toBe(true);
  for (const system of ['linux', 'win32'] as const) {
    expect(restrictionPath('/cafe\u0301/a', system).inside('/café')).toBe(false);
    expect(restrictionPath('/CAFÉ/a', system).inside('/café')).toBe(system === 'win32');
  }
});

it.skipIf(host === 'win32')('M3 reads a dangling link once per decision and follows a later change', () => {
  const link = path.join(full, 'dangling');
  const first = path.join(full, 'first'), second = path.join(full, 'second');
  fs.symlinkSync(first, link);
  const read = vi.spyOn(fs, 'readlinkSync');
  const lookup = paths.createPathLookup();
  expect(lookup.canonical(link)).toBe(first);
  const calls = read.mock.calls.length;
  expect(calls).toBeGreaterThan(0);
  expect(lookup.canonical(link)).toBe(first);
  expect(read.mock.calls).toHaveLength(calls);
  fs.renameSync(link, link + '-old');
  fs.symlinkSync(second, link);
  expect(paths.createPathLookup().canonical(link)).toBe(second);
});

it('P3 resolves only the fixed part of a glob', () => {
  expect(paths.matchesPathPattern(path.join(full, 'sub/future'), path.join(short, 'sub/**'), base, true, matchGlob)).toBe(true);
  expect(paths.canonicalPathPattern(path.join(short, 'sub', '**'))).toBe(path.join(full, 'sub', '**'));
});

it.skipIf(host === 'win32')('P4 keeps symlinks distinct from spelling aliases', () => {
  const link = path.join(base, 'link');
  fs.symlinkSync(full, link);
  expect(paths.matchesPathPattern('link/a', 'link/**', base, false, matchGlob)).toBe(false);
  expect(paths.pathSpelling(link)).toBe(link);
  expect(paths.pathSpelling(short)).toBe(full);
});

function edit(file: string, pattern: string, action: 'allow' | 'deny' = 'deny', root = full) {
  return explain('Edit', { file_path: file }, { [action]: ['Edit(' + pattern + ')'] }, root).decision;
}

it('A1 matches project paths under either spelling', () => {
  for (const [root, target] of pair()) {
    fs.mkdirSync(path.join(root, '.codebuddy'));
    fs.writeFileSync(path.join(root, '.codebuddy/settings.json'), JSON.stringify({ permissions: { deny: ['Edit(secrets/**)'] } }));
    expect(checkDeclarativePermission('Edit', { file_path: path.join(target, 'secrets/a') }, root)).toBe('deny');
  }
});

it('A2 matches root files under either spelling', () => {
  for (const [root, target] of pair()) expect(edit(path.join(target, 'package.json'), 'package.json', 'deny', root)).toBe('deny');
});

it('A3 tests each exclusion against both spellings', () => {
  for (const [dir, excluded] of [['authentication', 'AUTHEN~1'], ['AUTHEN~1', 'authentication']]) {
    expect(edit('src/other/a', 'src/**,!src/' + excluded + '/**', 'allow')).toBe('allow');
    expect(edit('src/' + dir + '/a', 'src/**,!src/' + excluded + '/**', 'allow')).toBe('ask');
  }
});

it.skipIf(host === 'win32')('A4 folds case and accents on macOS but preserves Linux names', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    simulate(platform);
    const expected = platform === 'darwin' ? 'deny' : 'ask';
    expect(edit('SECRETS/a', 'secrets/**')).toBe(expected);
    expect(edit('.ENV', '.env')).toBe(expected);
    expect(edit('donne\u0301es/a', 'données/**')).toBe(expected);
  }
});

it.skipIf(host === 'win32')('A5 requires the real destination too', () => {
  fs.symlinkSync(base, path.join(full, 'src/link'));
  expect(edit('src/link/a', 'src/**', 'allow')).toBe('ask');
  expect(edit('src/a', 'src/**', 'allow')).toBe('allow');
  expect(edit('src/link/a', 'src/**')).toBe('deny');
});

it('A6 resolves the home prefix on both sides', () => {
  vi.stubEnv('HOME', short);
  expect(edit(path.join(full, 'sub/a'), '~/sub/**')).toBe('deny');
});

it.skipIf(host === 'win32')('A7 does not turn a linked rule prefix into a grant outside', () => {
  fs.symlinkSync(base, path.join(full, 'alias'));
  expect(edit('alias/a', 'alias/**', 'allow')).toBe('ask');
});

function shell(cwd: string, action: ShellRule['action'], constraints: ShellRule['constraints']) {
  const policy = new ExecPolicy({ defaultAction: 'ask' });
  policy.addRule({ name: 'probe', pattern: 'git', priority: 100, enabled: true, action, constraints });
  return policy.evaluate('git', ['status'], cwd).matchedRule?.action;
}

it('B1 restricts both names of a directory', () => {
  for (const [cwd, dir] of pair()) for (const action of ['deny', 'ask'] as const) {
    expect(shell(cwd, action, { allowedDirs: [dir] })).toBe(action);
    expect(shell(base, action, { allowedDirs: [dir] })).toBeUndefined();
  }
});

it('B2 excludes both names from a grant', () => {
  for (const [cwd, dir] of pair()) for (const action of ['allow', 'sandbox'] as const) {
    expect(shell(cwd, action, { deniedDirs: [dir] })).toBeUndefined();
    expect(shell(base, action, { deniedDirs: [dir] })).toBe(action);
  }
});

it.skipIf(host === 'win32')('B3 does not grant through a link out', () => {
  const link = path.join(full, 'link');
  fs.symlinkSync(base, link);
  expect(shell(link, 'allow', { allowedDirs: [full] })).toBeUndefined();
});

it.skipIf(host === 'win32')('B4 keeps a refusal even if only one spelling is excepted', () => {
  const link = path.join(full, 'link');
  fs.symlinkSync(base, link);
  expect(shell(link, 'deny', { deniedDirs: [full] })).toBe('deny');
  expect(shell(link, 'deny', { deniedDirs: [base + '/unrelated'] })).toBe('deny');
});

function resolve(file: string, value: string, action: PolicyAction, negate = false) {
  const policy = new PolicyResolver({ ...DEFAULT_POLICY_CONFIG, globalRules: [
    { group: 'group:fs:write', action, priority: 100, conditions: [{ type: 'path', value, negate }] },
    { group: 'group:fs:write', action: action === 'allow' ? 'deny' : 'allow' },
  ] });
  return policy.resolve('create_file', { args: { path: file } }).action;
}

it('C1 matches the fixed prefix of path conditions in either direction', () => {
  for (const [root, dir] of pair()) {
    expect(resolve(path.join(dir, 'sub/a'), root + '/sub/**', 'deny')).toBe('deny');
    expect(resolve(path.join(dir, 'other/a'), root + '/sub/**', 'deny')).toBe('allow');
  }
});

it('C2 excludes a grant on either spelling', () => {
  for (const [root, dir] of pair()) expect(resolve(path.join(dir, 'sub/a'), root + '/sub/**', 'allow', true)).toBe('deny');
});

it.skipIf(host === 'win32')('C3 asks for the decomposed name at any depth', () => {
  simulate('darwin');
  expect(resolve('DONNE\u0301ES/a', '**/données/**', 'confirm')).toBe('confirm');
  const priority = new PolicyResolver({ ...DEFAULT_POLICY_CONFIG, globalRules: [
    { group: 'group:fs', action: 'confirm', priority: 10, conditions: [{ type: 'path', value: 'données/*' }] },
    { group: 'group:fs', action: 'deny' },
  ] });
  expect(priority.resolve('create_file', { args: { path: 'DONNE\u0301ES/a' } }).action).toBe('deny');
});

it.skipIf(host === 'win32')('C4 checks the real destination before granting', () => {
  fs.symlinkSync(base, path.join(full, 'link'));
  expect(resolve(full + '/link/a', full + '/*/*', 'allow')).toBe('deny');
  expect(resolve(full + '/link', full + '/**', 'allow')).toBe('deny');
  expect(resolve(full + '/sub', full + '/**', 'allow')).toBe('allow');
  expect(resolve(full + '/a', full + '/**', 'allow')).toBe('allow');
  expect(resolve(full + '/sub/a', full + '/*/*', 'allow')).toBe('allow');
});

it.skipIf(host === 'win32')('C5 requires a known destination for a negated grant', () => {
  fs.symlinkSync('loop', path.join(full, 'loop'));
  expect(resolve(full + '/loop/a', full + '/sub/**', 'allow', true)).toBe('deny');
});

function skill(name = 'runner', recorded = name) {
  for (const root of [short, full]) {
    const dir = path.join(root, 'imported-probe');
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tools', name), 'content', { mode: 0o644 });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), [
      '---', 'source: probe', 'scripts:', '  - path: tools/' + recorded,
      '    sourcePath: original', '    warnings: [review]', '---', '',
    ].join('\n'));
  }
  return { ...process.env, CODEBUDDY_IMPORTED_SKILL_ROOTS: full };
}

it('D1 identifies a manifest-only script from a short cwd', () => {
  const hits = findImportedScriptHits('cat imported-probe/tools/runner', short, [], skill());
  expect(hits.find(hit => hit.file.endsWith('runner'))).toMatchObject({ allowed: false, warnings: ['review'] });
});

it('D2 preserves the exact source and hash requirements', () => {
  const env = skill();
  const sha256 = sha256File(path.join(full, 'imported-probe/tools/runner'));
  for (const hash of [sha256, 'other']) {
    const hits = findImportedScriptHits('cat imported-probe/tools/runner', short,
      [{ source: 'probe', path: 'original', sha256: hash }], env);
    expect(hits.find(hit => hit.file.endsWith('runner'))?.allowed).toBe(hash === sha256);
  }
});

it.skipIf(host === 'win32')('D3 compares the relative manifest name on macOS', () => {
  simulate('darwin');
  const hits = findImportedScriptHits('cat imported-probe/tools/CAFE\u0301', full, [], skill('CAFE\u0301', 'café'));
  expect(hits.some(hit => hit.warnings.includes('review'))).toBe(true);
});

it('D4 detects directory overlap without relying on the generic fallback', () => {
  const hits = findImportedScriptHits('find . -exec echo {} +', short, [], skill(), 'shell', 1);
  expect(hits.some(hit => hit.covering?.startsWith('find over '))).toBe(true);
});

it('E1 enforces all four combinations of blocked and cited paths', () => {
  for (const root of [short, full]) for (const target of [short, full]) {
    const sandbox = new SandboxManager({ blockedPaths: [] });
    sandbox.blockPath(path.join(root, 'sub'));
    expect(sandbox.checkRestrictions('cat ' + path.join(target, 'sub/a').replaceAll('\\', '/'), base).valid).toBe(false);
  }
});

it.skipIf(host === 'win32')('E2 compares decomposed sandbox paths', () => {
  simulate('darwin');
  const sandbox = new SandboxManager({ blockedPaths: [full + '/données'] });
  expect(sandbox.checkRestrictions('cat ' + full + '/DONNE\u0301ES/a', base).valid).toBe(false);
});

it('E3 resolves the protected name in the direct validator', () => {
  BLOCKED_PATHS.push(path.join(short, 'sub'));
  try {
    expect(validateCommand('cat ' + path.join(full, 'sub/a').replaceAll('\\', '/')).reason).toContain('protected path');
  } finally { BLOCKED_PATHS.pop(); }
});

it.skipIf(host === 'win32')('E4 compares macOS case in the direct validator', () => {
  simulate('darwin');
  expect(validateCommand('cat /ETC/PASSWD').reason).toContain('protected path');
});

it('F1 refuses the other name of HOME', () => {
  vi.spyOn(os, 'homedir').mockReturnValue(full);
  vi.stubEnv('HOME', full);
  vi.stubEnv('USERPROFILE', full);
  expect(() => createUserDataScope(short, 'fix app.ts')).toThrow('not HOME');
});

it.skipIf(host === 'win32')('F2 includes a data alias pointing inside the project', () => {
  const target = path.join(full, 'sub/value');
  fs.writeFileSync(target, 'fixture');
  for (const root of [short, full]) fs.symlinkSync(target, path.join(root, 'data.csv'));
  expect(createUserDataScope(short, 'fix app.ts').paths).toContain(target);
});

it('F3 counts a path only once when another hard link is outside', () => {
  const file = path.join(full, 'data.csv');
  fs.writeFileSync(file, 'fixture');
  const alias = path.join(short, 'data.csv');
  fs.linkSync(file, alias);
  expect(withUserDataScope({ root: full, paths: [file, alias] }, hasUncoveredUserDataLinks)).toBe(true);
});

function guard(parent: string, data: string) {
  return withUserDataScope({ root: full, paths: [data] }, () =>
    writeGuardRefusal({ workspaceRoots: [full], resolvedPath: parent, access: 'write' })?.reason);
}

it('F4 protects the parent of an inherited short path', () => {
  expect(guard(path.join(full, 'sub'), path.join(short, 'sub/data.csv'))).toBe('user_data_protected');
});

it.skipIf(host === 'win32')('F5 protects a parent with different case and accents', () => {
  simulate('darwin');
  expect(guard(full + '/DONNE\u0301ES', full + '/données/data.csv')).toBe('user_data_protected');
});

it.skipIf(host === 'win32')('G1 checks project configuration links under mixed case', () => {
  simulate('darwin');
  fs.mkdirSync(full + '/.CODEBUDDY');
  fs.writeFileSync(base + '/fixture', '{}');
  fs.symlinkSync(base + '/fixture', full + '/.CODEBUDDY/settings.json');
  expect(() => previewText(full + '/.CODEBUDDY/settings.json')).toThrow('outside');
});

it.skipIf(host === 'win32')('G2 does not recover untrusted configuration under mixed case', () => {
  simulate('darwin');
  fs.mkdirSync(full + '/.CODEBUDDY');
  const file = full + '/.CODEBUDDY/settings.json';
  fs.writeFileSync(file + '.bak', '{"recovered":true}');
  expect(readForEdit(file, null, { persistRecovery: false })).toBeNull();
});

it('G3 stops at the other spelling of HOME', () => {
  vi.spyOn(os, 'homedir').mockReturnValue(full);
  vi.stubEnv('HOME', full);
  vi.stubEnv('USERPROFILE', full);
  fs.mkdirSync(path.join(short, '.codebuddy'));
  expect(projectRoots(path.join(short, 'sub'))).not.toContain(short);
});

it.skipIf(host === 'win32')('G4 compares future operands, preserving Linux case', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    simulate(platform);
    expect(refusedByRule(['cat', 'café.txt'], analyzeShellCommand('cat CAFE\u0301.txt', full))).toBe(platform === 'darwin');
  }
});

it.skipIf(host === 'win32')('G5 locks existing tests under macOS case folding', () => {
  simulate('darwin');
  armImplementationTestLock(full);
  try {
    expect(matchesImplementationTestLock('Tests/a.ts')).toBe(true);
    expect(matchesImplementationTestLock('a.TEST.ts')).toBe(true);
  } finally { disarmImplementationTestLock(); }
});

it.skipIf(host === 'win32')('G6 refuses unsafe future roots too', () => {
  simulate('darwin');
  for (const root of [full + '/CAFE\u0301', full + '/CAFE\u0301/.SSH/new', '/ETC']) {
    expect(isUnsafeSandboxRoot(root, full + '/café')).toBe(true);
  }
});

it('G7 accepts a regular Git pointer under a short name', () => {
  for (const root of [short, full]) fs.writeFileSync(path.join(root, '.git'), 'gitdir: ' + path.join(full, 'sub'));
  expect(resolveLinkedGitReadOnlyRoots(short)).toEqual([path.join(full, 'sub')]);
  const common = path.join(full, 'sub/commondir');
  fs.writeFileSync(common, path.join(short, 'src'));
  expect(resolveLinkedGitReadOnlyRoots(short)).toEqual([path.join(full, 'sub'), path.join(full, 'src')]);
  if (host !== 'win32') {
    fs.renameSync(common, common + '-file');
    fs.symlinkSync(common + '-file', common);
    expect(resolveLinkedGitReadOnlyRoots(short)).toHaveProperty('error');
  }
  if (host !== 'win32') {
    fs.symlinkSync(path.join(full, '.git'), path.join(base, '.git'));
    expect(resolveLinkedGitReadOnlyRoots(base)).toHaveProperty('error');
  }
});

it.skipIf(host === 'win32')('G8 requires the exact skills root for a future file', () => {
  simulate('darwin');
  const manager = new TrustFolderManager();
  // A future leaf also needs the lexical HOME used by the manager. The
  // fixture's native parent may have expanded a temporary directory alias.
  const home = os.homedir();
  expect(native(home)).toBe(path.dirname(base));
  expect(manager.isReadableSkillsPath(path.join(home, '.codebuddy/SKILLS/example'))).toBe(false);
  expect(manager.isReadableSkillsPath(path.join(home, '.codebuddy/skills/example'))).toBe(true);
});

it('G9 accepts other names but not links leaving the workspace', () => {
  expect(pathBoundaryOf([path.join(short, 'sub')], full)).toBeNull();
  if (host !== 'win32') {
    fs.symlinkSync(base, path.join(full, 'link'));
    expect(pathBoundaryOf(['link/a'], full)).toBe('outside');
  }
});

it('G10 shares the working directory identity but keeps exact tool arguments', () => {
  const key = buildToolApprovalKey('edit', { path: 'a' }, short);
  expect(buildToolApprovalKey('edit', { path: 'a' }, full)).toBe(key);
  expect(buildToolApprovalKey('edit', { path: 'A' }, full)).not.toBe(key);
});

it('G11 binds the shell keys to the same working directory', async () => {
  const policy = new ExecPolicy();
  expect(policy.evaluateShellCommand('echo ok', short).approvalKey).toBe(policy.evaluateShellCommand('echo ok', full).approvalKey);
  for (const root of [short, full]) fs.writeFileSync(path.join(root, 'probe'), 'fixture');
  const first = await evaluateShellExecution('./probe', short);
  const second = await evaluateShellExecution('./probe', full);
  // PowerShell retains only the program name. The default policy asks for either spelling.
  if (host === 'win32') {
    expect([first.action, second.action]).toEqual(['ask', 'ask']);
  } else {
    for (const result of [first, second]) {
      expect(result.executableIdentities.some(entry => entry.resolvedPath === path.join(full, 'probe'))).toBe(true);
    }
  }
  expect(first.approvalKey).toBe(second.approvalKey);
});

it.skipIf(host === 'win32')('G12 checks the actual search operand under either spelling', async () => {
  const { BashTool } = await import('../../src/tools/bash/bash-tool.js');
  const sandbox = await import('../../src/sandbox/os-sandbox.js');
  const exec = vi.fn(async (_binary: string, _args: string[]) =>
    ({ exitCode: 0, stdout: 'probe', stderr: '', sandboxed: true }));
  const create = vi.spyOn(sandbox, 'createSandboxForMode').mockResolvedValue({ updateConfig: vi.fn(), exec } as never);
  const tool = new BashTool();
  Object.assign(tool, { currentDirectory: short, sessionWorkspaceRoot: full });
  expect(await tool.grep('probe', 'sub')).toMatchObject({ success: true, output: 'probe' });
  expect(create).toHaveBeenCalledWith('read-only', full, expect.any(Array));
  expect(exec.mock.calls[0]?.[1].slice(-3)).toEqual(['--', 'probe', 'sub']);
  fs.symlinkSync(base, path.join(short, 'out'));
  expect((await tool.grep('probe', 'out')).error).toContain('outside');
  expect(exec).toHaveBeenCalledTimes(1);
  // A missing file reaches realpath only after the lexical membership test.
  expect((await tool.grep('probe', 'sub/missing')).error).toContain('ENOENT');
  const link = path.join(base, 'other');
  fs.symlinkSync(full, link);
  expect((await tool.grep('probe', link)).error).toContain('outside');
});

it('G13 equates spelling aliases for a reviewed file exactly once', async () => {
  const { ToolHandler } = await import('../../src/agent/tool-handler.js');
  const { ConfirmationService } = await import('../../src/utils/confirmation-service.js');
  const handler = Object.create(ToolHandler.prototype) as InstanceType<typeof ToolHandler>;
  vi.spyOn(handler, 'getWorkingDirectory').mockReturnValue(full);
  const args = { path: 'sub/a' };
  const scope = buildToolApprovalKey('edit', args, full);
  const alias = path.join(full, 'alias');
  fs.symlinkSync(path.join(full, 'sub'), alias, 'junction');
  await handler['withReviewedFile']('edit', args, scope, path.join(full, args.path), async () => {
    const review = ConfirmationService.getInstance()['actionReviewer'].getStore()!;
    const options = { filename: path.join(short, args.path), operation: 'edit', approvalKey: scope };
    expect(await review({ ...options, filename: path.join(base, 'outside') }, 'file')).toBeUndefined();
    expect(await review({ ...options, filename: path.join(alias, 'a') }, 'file')).toBeUndefined();
    args.path = 'sub/b';
    expect(await review(options, 'file')).toBeUndefined();
    args.path = 'sub/a';
    expect(await review(options, 'file')).toEqual({ confirmed: true });
    expect(await review(options, 'file')).toBeUndefined();
    return { success: true };
  });
});

it('G14 classifies future private files under a decomposed home', async () => {
  const { classifySecretPath } = await import('../../src/security/secret-files.js');
  vi.stubEnv('HOME', '/qa/café');
  expect(classifySecretPath('/qa/cafe\u0301/.ssh/future', undefined, { platform: 'darwin' }).secret).toBe(true);
});

it.skipIf(host === 'win32')('H1 terminates the ancestor walk on macOS', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { workspaceFileRefusal } from './src/security/workspace-file-policy.ts';
    import fs from 'node:fs';
    const root = process.argv[1];
    for (const dir of ['projet', 'PROJET']) fs.mkdirSync(root + '/' + dir, { recursive: true });
    const native = fs.realpathSync.native;
    fs.realpathSync.native = name => native(name).replace(root + '/PROJET', root + '/projet');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    console.log(workspaceFileRefusal(process.argv[1] + '/PROJET/a', 'write', process.argv[1] + '/projet'));
  `, base], { timeout: 5000, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe('null');
}, 10000);

it('H2 accepts short paths without accepting symbolic links', () => {
  expect(workspaceFileRefusal(path.join(short, 'sub/a'), 'write', full)).toBeNull();
  if (host !== 'win32') {
    fs.symlinkSync(path.join(full, 'sub'), path.join(full, 'link'));
    expect(workspaceFileRefusal('link/a', 'write', full)).toContain('link');
  }
});

it('I1 uses the simple realpath fallback for Git roots', () => {
  execFileSync('git', ['init', '-q', full]);
  vi.mocked(fs.realpathSync.native).mockImplementation(() => { throw new Error('EINVAL'); });
  expect(validateWorkspaceRepo({ name: 'probe', path: full }, path.join(base, 'config')).valid).toBe(true);
});

it('I2 recognises a personal config read under the long name', () => {
  vi.spyOn(os, 'homedir').mockReturnValue(short);
  vi.stubEnv('HOME', short);
  vi.stubEnv('USERPROFILE', short);
  const file = path.join(full, '.codebuddy/workspace.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{');
  fs.writeFileSync(file + '.bak', '{"repos":[]}');
  expect(readWorkspaceConfigForEdit(file)).toEqual({ repos: [] });
});

it('I3 uses the same canonical roots for open descriptors and backups', () => {
  const file = path.join(full, 'probe');
  const fd = fs.openSync(file, 'w');
  try {
    expect(fdInside(fd, [short], file, path.join(base, 'no-proc'))).toBe(true);
    expect(fdInside(fd, [path.join(full, 'sub')], file, path.join(base, 'no-proc'))).toBe(false);
    expect(inspectAuditRoot(short)).toEqual({ ok: true, effective: full });
    const sibling = full + '2';
    fs.mkdirSync(sibling);
    const other = path.join(sibling, 'probe');
    const outside = fs.openSync(other, 'w');
    try {
      expect(fdInside(outside, [short], other, path.join(base, 'no-proc'))).toBe(false);
    } finally { fs.closeSync(outside); }
    if (host !== 'win32') {
      const file = path.join(full, 'config.toml');
      fs.writeFileSync(file, '');
      fs.chmodSync(file, 0o644);
      const audit = runConsolidatedSecurityAudit({ profileDir: short, projectDir: sibling, env: {},
        sandbox: { recommended: 'bwrap', reason: 'fixture' }, fix: true });
      expect(audit.fixes.some(item => item.ok)).toBe(true);
      const backups = path.join(full, 'security-audit-backups');
      const [stamp] = fs.readdirSync(backups);
      expect(fs.readFileSync(path.join(backups, stamp!, 'manifest.json'), 'utf8')).toContain('config.toml');
      expect(fs.existsSync(path.join(sibling, 'security-audit-backups'))).toBe(false);
    }
  } finally { fs.closeSync(fd); }
});

it.skipIf(host === 'win32')('I4 compares canonical MCP destinations on macOS', () => {
  simulate('darwin');
  expect(isConfinedTarget(full + '/données', full + '/DONNE\u0301ES/futur')).toBe(false);
  for (const dir of ['données', 'DONNE\u0301ES']) fs.mkdirSync(path.join(full, dir), { recursive: true });
  vi.mocked(fs.realpathSync.native).mockImplementation(((file: string) =>
    native(file).replace('DONNE\u0301ES', 'données')) as never);
  expect(isConfinedTarget(full + '/données', full + '/DONNE\u0301ES/futur')).toBe(true);
  expect(isConfinedTarget(full + '/données', full + '/DONNE\u0301ES2/futur')).toBe(false);
});

it.skipIf(host === 'win32')('does not add an outside sibling as a read-only mount', ({ skip }) => {
  const sibling = full.toUpperCase().replace(base.toUpperCase(), base);
  if (fs.existsSync(sibling)) skip();
  fs.mkdirSync(sibling);
  const target = path.join(sibling, 'data.csv');
  fs.writeFileSync(target, 'fixture');
  fs.symlinkSync(target, path.join(full, 'data.csv'));
  simulate('darwin');
  expect(() => createUserDataScope(full, 'fix app.ts')).toThrow('ambiguous project boundary');
  vi.stubEnv('CODEBUDDY_HOME', sibling);
  expect(() => projectMetadataReadOnlyPaths(full)).toThrow('sandbox profile');
});

it('resolves a shared blocked path once per sandbox decision', () => {
  const name = path.join(short, 'sub');
  const sandbox = new SandboxManager({ blockedPaths: [name] });
  BLOCKED_PATHS.push(name);
  try {
    const resolve = vi.mocked(fs.realpathSync.native);
    for (const command of ['echo one', 'echo two']) {
      resolve.mockClear();
      expect(sandbox.validateCommand(command, base).valid).toBe(true);
      expect(resolve.mock.calls.filter(([file]) => file === name)).toHaveLength(1);
    }
  } finally { BLOCKED_PATHS.pop(); }
});

it('resolves a rule directory once across both checks of a shell segment', () => {
  const policy = new ExecPolicy({ defaultAction: 'ask' });
  policy.addRule({ name: 'scope', pattern: 'probe', action: 'deny', priority: 100, enabled: true,
    constraints: { allowedDirs: [short] } });
  const resolve = vi.mocked(fs.realpathSync.native);
  for (let i = 0; i < 2; i++) {
    resolve.mockClear();
    expect(policy.evaluateShellCommand('probe', base).action).toBe('ask');
    expect(resolve.mock.calls.filter(([file]) => file === short)).toHaveLength(1);
  }
});
