import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { traceVoiceLatency } from '../../src/sensory/voice-latency.js';

const beforeOpen = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      beforeOpen.run?.();
      return fs.openSync(...args);
    },
  };
});

let directory: string | undefined;
afterEach(() => {
  beforeOpen.run = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

it.each([
  { pathExists: true, targetExists: true },
  { pathExists: true, targetExists: false },
  { pathExists: false, targetExists: true },
  { pathExists: false, targetExists: false },
])('rejects a symlink during open (path exists: $pathExists, target exists: $targetExists)', ({ pathExists, targetExists }) => {
  directory = mkdtempSync(join(tmpdir(), 'latency-race-'));
  const file = join(directory, 'events.jsonl');
  const target = join(directory, 'target');
  if (pathExists) writeFileSync(file, '');
  if (targetExists) writeFileSync(target, 'intact');
  beforeOpen.run = () => {
    beforeOpen.run = undefined;
    if (pathExists) unlinkSync(file);
    symlinkSync(target, file);
  };
  traceVoiceLatency('human_start', {}, {
    CODEBUDDY_VOICE_LATENCY: 'true', CODEBUDDY_VOICE_LATENCY_JSONL: file,
  });
  if (targetExists) expect(readFileSync(target, 'utf8')).toBe('intact');
  else expect(existsSync(target)).toBe(false);
  expect(readdirSync(directory).some(name => name.startsWith('.voice-latency-'))).toBe(false);
});
