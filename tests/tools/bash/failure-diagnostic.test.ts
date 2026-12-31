import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatFailedProcessOutput } from '../../../src/tools/bash/failure-diagnostic.js';
import { resetToolchainCache } from '../../../src/utils/toolchain-summary.js';

describe('failed command observation (banc Hermes 20/10, lots 1 et 5)', () => {
  let bin: string;
  beforeEach(() => {
    resetToolchainCache();
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-diag-'));
    fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\n');
    fs.chmodSync(path.join(bin, 'python3'), 0o755);
  });
  afterEach(() => fs.rmSync(bin, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')('points to python3 after exit 127 (v18-01-buddy-1)', () => {
    const text = formatFailedProcessOutput('', 'sh: 1: python: not found\n', 127, 'sandbox:landlock', { PATH: bin });
    expect(text).toContain('sh: 1: python: not found');
    expect(text).toContain('[sandbox:landlock; exit code 127]');
    expect(text).toContain('`python3` is available');
  });

  it('keeps stdout when stderr is also present', () => {
    const text = formatFailedProcessOutput('partial line\n', 'boom\n', 2, 'sandbox:landlock', { PATH: bin });
    expect(text).toContain('partial line');
    expect(text).toContain('boom');
    expect(text).toContain('[sandbox:landlock; exit code 2]');
  });

  it('keeps the historical shape for a single stream', () => {
    expect(formatFailedProcessOutput('', 'boom\n', 2, 'sandbox:landlock', { PATH: bin }))
      .toBe('boom\n[sandbox:landlock; exit code 2]');
    expect(formatFailedProcessOutput('', '', 1, 'sandbox:landlock', { PATH: bin }))
      .toBe('Command exited with code 1\n[sandbox:landlock; exit code 1]');
  });

  it('says a transient failure is retried unchanged (v18-09-buddy-1)', () => {
    const text = formatFailedProcessOutput('', 'Temporary unavailable: run the same command again\n', 17, 'sandbox:landlock', { PATH: bin });
    expect(text).toContain('transient');
    expect(text).toContain('re-run the same command');
  });

  it('présente /tmp comme brouillon éphémère (jamais lieu de livrable) lors d’un refus hors racines inscriptibles', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-diag-outside-'));
    const cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-diag-cwd-'));
    try {
      // Simuler une cible hors de cwd et hors de /tmp afin de déclencher outsideWritableRootsHint
      const blockedTarget = '/var/opt/livrable-externe/rapport.md';
      const text = formatFailedProcessOutput(
        '',
        `mkdir: cannot create directory '${blockedTarget}': Read-only file system\n`,
        1,
        'sandbox:bubblewrap',
        { PATH: bin },
        undefined,
        `mkdir -p "${blockedTarget}"`,
        cwdDir,
      );
      expect(text).toContain('hors des dossiers inscriptibles');
      expect(text).toContain('--add-dir');
      expect(text).toMatch(/\/tmp.*brouillon éphémère/i);
      expect(text).toMatch(/effacé à chaque appel/i);
      expect(text).not.toContain(`${path.resolve(cwdDir)}, /tmp)`);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
      fs.rmSync(cwdDir, { recursive: true, force: true });
    }
  });
});
