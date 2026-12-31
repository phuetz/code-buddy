import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { analyzeShellCommand } from '../../src/security/command-analysis.js';
import {
  clearPermissionsCache,
  type DeclarativePermissions,
  explainDeclarativePermissionFromPermissions as explain,
} from '../../src/security/declarative-rules.js';
import { checkUserDenyRules, resetDenyGuardCache } from '../../src/security/bash-allowlist/deny-guard.js';

const root = path.resolve('/work/project');

describe('a file deny rule without a folder names the file at the root', () => {
  const permissions = { deny: ['Read(.env)', 'Edit(secrets.json)'] };
  it.each([
    ['view_file', './.env'],
    ['view_file', path.join(root, '.env')],
    ['file_read', 'src/../.env'],
    ['str_replace_editor', './secrets.json'],
    ['str_replace_editor', path.join(root, 'secrets.json')],
  ])('%s %s', (tool, file) => {
    expect(explain(tool, { path: file }, permissions, root).decision).toBe('deny');
  });

  it('does not widen an allow rule', () => {
    const allow = { allow: ['Read(notes.txt)'] };
    expect(explain('view_file', { path: path.join(root, 'notes.txt') }, allow, root).decision).toBe('ask');
  });
});

// Exercise each grammar on every host. A refusal by cmd must never stand in for
// the positive check of a POSIX redirection or descriptor.
function checkSyntax(command: string, permissions: DeclarativePermissions, portable: string, rule: string) {
  const args = { command };
  const bash = explain('bash', args, permissions, root, analyzeShellCommand(command, root, 'sh'));
  expect(bash).toEqual({ decision: 'allow', matchedRule: rule });
  const cmd = explain('bash', args, permissions, root, analyzeShellCommand(command, root, 'cmd'));
  expect(cmd.decision).toBe(command === portable ? 'allow' : 'ask');
  const expected = { decision: 'allow', matchedRule: rule };
  expect(explain('bash', { command: portable }, permissions, root)).toEqual(expected);
  expect(explain('bash', { command: portable }, permissions, root, analyzeShellCommand(portable, root, 'cmd')))
    .toEqual(expected);
}

function expectAsk(command: string, permissions: DeclarativePermissions) {
  expect(explain('bash', { command }, permissions, root).decision).toBe('ask');
  for (const shell of ['sh', 'cmd'] as const) {
    const analysis = analyzeShellCommand(command, root, shell);
    expect(explain('bash', { command }, permissions, root, analysis).decision, shell).toBe('ask');
  }
}

describe('a command allow rule does not cover writing to a file', () => {
  const allow = { allow: ['Bash(echo *)', 'Bash(git *)'] };
  it.each(['echo a > notes.txt', 'git diff >> notes.txt', 'echo a &> notes.txt', 'echo a>notes.txt', 'echo a <> notes.txt'])(
    'asks for %s', (command) => { expectAsk(command, allow); });
  it.each([
    ['echo a', 'echo a', 'Bash(echo *)'],
    ['echo "a > b"', 'echo "a b"', 'Bash(echo *)'],
    ['git status > /dev/null', 'git status', 'Bash(git *)'],
    ['git log >>/dev/null', 'git log', 'Bash(git *)'],
  ])('checks the shell syntax of %s', (command, portable, rule) => {
    checkSyntax(command, allow, portable, rule);
  });
});

describe('copying a descriptor writes no file', () => {
  const allow = { allow: ['Bash(git *)'] };
  it.each([
    ['git status 2>&1', 'git status'],
    ['git log >/dev/null 2>&1', 'git log'],
    ['git status >&2', 'git status'],
    ['git status 2>&-', 'git status'],
    ['git status 2>&1 && git log', 'git status && git log'],
  ])('checks descriptor syntax for %s', (command, portable) => {
    checkSyntax(command, allow, portable, 'Bash(git *)');
  });
  it.each(['git status >&notes.txt', 'git status 2>&1.log', 'git status 2>&1 > notes.txt', 'git status 2>&1 & make', 'git status >& notes.txt', 'git status & 1'])(
    'asks for %s', (command) => { expectAsk(command, allow); });
});

describe('a deny rule bound to a folder', () => {
  let home = '';
  const previous = process.env.CODEBUDDY_HOME;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'deny-scope-'));
    process.env.CODEBUDDY_HOME = home;
    fs.writeFileSync(path.join(home, 'exec-approvals.json'), JSON.stringify({
      patterns: [{ id: 'd', pattern: 'make deploy', type: 'exact', decision: 'deny', enabled: true, cwd: root }],
    }));
    resetDenyGuardCache();
    clearPermissionsCache();
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.CODEBUDDY_HOME;
    else process.env.CODEBUDDY_HOME = previous;
    resetDenyGuardCache();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('holds in its subfolders, and not next to or above it', () => {
    const denied = (cwd: string) => checkUserDenyRules('make deploy', cwd).denied;
    expect(denied(root)).toBe(true);
    expect(denied(path.join(root, 'apps', 'web'))).toBe(true);
    expect(denied(path.join(root, '..hidden'))).toBe(true);
    expect(denied(`${root}-other`)).toBe(false);
    expect(denied(path.dirname(root))).toBe(false);
  });
});
