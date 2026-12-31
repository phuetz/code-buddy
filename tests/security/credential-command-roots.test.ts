import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { analyzeShellCommand } from '../../src/security/command-analysis.js';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';
import * as profile from '../../src/utils/codebuddy-home.js';
import { directoryLink } from '../setup/platform-fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('builds the credential root list once per command, including colon-separated names', () => {
  const cmd = 'cat ./notes.txt ../docs/other.txt HEAD:readme.md';
  const cwd = process.cwd();
  const parsed = analyzeShellCommand(cmd, cwd, 'sh');
  const configured = vi.spyOn(profile, 'getConfiguredCodeBuddyHome');
  expect(findCredentialPathInCommand(cmd, process.platform, cwd, parsed)).toBeNull();
  expect(configured).toHaveBeenCalledOnce();
  expect(findCredentialPathInCommand(cmd, process.platform, cwd, parsed)).toBeNull();
  expect(configured).toHaveBeenCalledTimes(2);
});

it('checks relative paths against the current target of a credential link between words', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-links-'));
  try {
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const cwd = path.join(home, 'work');
    const link = path.join(home, '.config');
    const first = path.join(home, 'first');
    const second = path.join(home, 'second');
    for (const dir of [cwd, first, second]) fs.mkdirSync(dir);
    fs.symlinkSync(first, link, directoryLink);
    fs.symlinkSync(second, path.join(cwd, 'alias'), directoryLink);
    const cmd = 'cat ./notes.txt ../second/devices.json ./last.txt';
    expect(findCredentialPathInCommand(cmd, process.platform, cwd)).toBeNull();
    expect(findCredentialPathInCommand('cat ../first/devices.json', process.platform, cwd)).not.toBeNull();

    const parsed = analyzeShellCommand(cmd, cwd, 'sh');
    const entries = parsed.commands[0]!.paths;
    // The link points to "second" only for the middle operand. Checking
    // just the beginning and end of the command would miss the change.
    const operand = entries.find(entry => entry.index === 1)!;
    const token = operand.token;
    const old = path.join(home, 'old-link');
    Object.defineProperty(operand, 'token', { get() {
      if (!fs.existsSync(old)) {
        fs.renameSync(link, old);
        fs.symlinkSync(second, link, directoryLink);
      }
      return token;
    } });
    const last = entries.find(entry => entry.index === 2)!;
    const lastToken = last.token;
    Object.defineProperty(last, 'token', { get() {
      fs.renameSync(link, path.join(home, 'new-link'));
      fs.renameSync(old, link);
      return lastToken;
    } });
    expect(findCredentialPathInCommand(cmd, process.platform, cwd, parsed)).toBe(token);
    expect(findCredentialPathInCommand('cat alias/devices.json', process.platform, cwd)).not.toBeNull();
    expect(findCredentialPathInCommand('cat alias/notes.txt', process.platform, cwd)).toBeNull();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  ['HOME', '.config/devices.json'],
  ['CODEBUDDY_HOME', 'fleet/devices.json'],
])('uses the current %s between commands', (variable, suffix) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'command-homes-'));
  try {
    const setRoot = (name: string) => {
      vi.stubEnv(variable, path.join(cwd, name));
      if (variable === 'HOME') vi.stubEnv('USERPROFILE', path.join(cwd, name));
    };
    const check = (name: string) => findCredentialPathInCommand(
      `cat ./${name}/${suffix}`, process.platform, cwd,
    );
    setRoot('first');
    expect(check('first')).toBe(`./first/${suffix}`);
    expect(check('next')).toBeNull();
    setRoot('next');
    expect(check('next')).toBe(`./next/${suffix}`);
    expect(check('first')).toBeNull();
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
