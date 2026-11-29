/**
 * Plan mode lets a bash expression run unprompted when SafeBinariesChecker
 * classifies it as read-only. Several "safe" binaries still write files:
 *   - `git diff|show --output=F` (only `git log --output` was guarded),
 *   - `uniq INPUT OUTPUT` (the second positional is the output file),
 *   - `sort -uo F` / `sort -no F` (only a lone `-o` was guarded).
 * Plan mode is a read-only contract: none of these may pass.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SafeBinariesChecker } from '../../src/security/safe-binaries.js';
import { PermissionModeManager } from '../../src/security/permission-modes.js';

describe('read-only classification rejects writing options', () => {
  let checker: SafeBinariesChecker;

  beforeEach(() => {
    SafeBinariesChecker.resetInstance();
    checker = SafeBinariesChecker.getInstance();
  });

  it.each([
    'git show --output=pwn.txt HEAD:a.txt',
    'git diff --output=pwn.txt',
    'git diff --output pwn.txt',
    'uniq a.txt pwn.txt',
    'uniq -c a.txt pwn.txt',
    'uniq a.txt $OUT',
    'sort -uo pwn.txt a.txt',
    'sort -no pwn.txt a.txt',
    'sort -ro pwn.txt a.txt',
  ])('treats %s as writing', (command) => {
    expect(checker.isSafeChain(command)).toBe(false);
  });

  it.each([
    'git diff',
    'git show HEAD:a.txt',
    'git log --oneline',
    'git diff --output-indicator-new=+ HEAD',
    'uniq a.txt',
    'uniq -c a.txt',
    'uniq -f 1 a.txt',
    'sort -u a.txt',
    'sort -t, -k2 a.txt',
    'sort -nr a.txt',
  ])('keeps %s read-only', (command) => {
    expect(checker.isSafeChain(command)).toBe(true);
  });

  it('refuses the writing form in plan mode', () => {
    const manager = new PermissionModeManager();
    manager.setMode('plan');
    expect(manager.checkPermission('sort -uo pwn.txt a.txt', 'bash').allowed).toBe(false);
    expect(manager.checkPermission('sort -u a.txt', 'bash').allowed).toBe(true);
  });
});
