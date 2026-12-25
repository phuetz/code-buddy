import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  describePythonToolchain,
  missingCommandHint,
  resetToolchainCache,
  resolveOnPath,
} from '../../src/utils/toolchain-summary.js';

describe.skipIf(process.platform === 'win32')('toolchain summary (banc Hermes 20/10, lot 1)', () => {
  let bin: string;
  beforeEach(() => {
    resetToolchainCache();
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'toolchain-'));
    const py3 = path.join(bin, 'python3');
    fs.writeFileSync(py3, '#!/bin/sh\n');
    fs.chmodSync(py3, 0o755);
  });
  afterEach(() => fs.rmSync(bin, { recursive: true, force: true }));

  it('reports python3 present and python missing, as on the bench host', () => {
    const env = { PATH: bin };
    expect(resolveOnPath('python3', env)).toBe(path.join(bin, 'python3'));
    expect(resolveOnPath('python', env)).toBeNull();
    expect(describePythonToolchain(env)).toBe('python3=available, python=missing (use python3)');
  });

  it('claims nothing when no interpreter exists', () => {
    expect(describePythonToolchain({ PATH: path.join(bin, 'nothing') })).toBeNull();
  });

  it('names python3 after the exact v18-01-buddy-1 failure', () => {
    const hint = missingCommandHint('sh: 1: python: not found', { PATH: bin });
    expect(hint).toContain('`python3` is available');
  });

  it('stays silent when the missing command has no sibling', () => {
    expect(missingCommandHint('sh: 1: cargo: not found', { PATH: bin })).toBeNull();
  });

  it('ignores a non-executable python3', () => {
    fs.chmodSync(path.join(bin, 'python3'), 0o644);
    expect(resolveOnPath('python3', { PATH: bin })).toBeNull();
  });
});
