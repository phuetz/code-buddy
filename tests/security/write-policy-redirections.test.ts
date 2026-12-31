import { expect, it } from 'vitest';
import { isShellWriteCommand } from '../../src/security/write-policy.js';

it.each([
  'node -e "const fn = () => 42; console.log(fn())"',
  'git log -1 --format="%h -> %s"',
  'jq ".items[] | select(.count >= 1)" data.json',
  'cargo test -- --nocapture 2>&1',
  'echo diagnostic >&2',
  'echo "literal > text"',
  'echo escaped\\>text',
  'ls 2>/dev/null',
])('does not mistake shell data or fd duplication for file writes: %s', command => {
  expect(isShellWriteCommand(command)).toBe(false);
});

it.each([
  'echo x>file', 'echo x >>file 2>/dev/null', 'ls 2>errors',
  'node -e "console.log(42)" >"file name"', 'echo x &>file',
  'echo x 2>&1 >file', 'cat <>file',
])('still detects actual file redirection: %s', command => {
  expect(isShellWriteCommand(command)).toBe(true);
});

it.each([
  'echo "$(echo x>file)"',
  'echo "`printf x>file`"',
])('still detects redirection inside quoted command substitutions: %s', command => {
  expect(isShellWriteCommand(command)).toBe(true);
});

it('detects nested shell writes with the Windows parser', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
  try {
    expect.soft(isShellWriteCommand('echo "$(echo x>file)"')).toBe(true);
    expect.soft(isShellWriteCommand('echo "`printf x>file`"')).toBe(true);
    expect(isShellWriteCommand('echo "literal > text"')).toBe(false);
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
