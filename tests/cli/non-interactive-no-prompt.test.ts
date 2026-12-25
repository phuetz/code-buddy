/**
 * Without a terminal, `buddy -p ""` (an empty `$PROMPT` in a CI job) or
 * `buddy "some message"` fell through to the interactive Ink UI, which
 * cannot read keys ("Raw mode is not supported") and never exits: the job
 * hung until an outer timeout killed it. A non-interactive process without a
 * usable prompt must fail fast with a clear message.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';

function runWithoutTerminal(args: string[]): Promise<{ exitCode: number | null; killed: boolean; stderr: string }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-no-tty-home-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR'),
  );
  return new Promise((resolve, reject) => {
    // `node --import tsx` keeps ONE process (the tsx CLI spawns a child that
    // would survive the SIGKILL below and keep the pipes open).
    const child = spawn(process.execPath, [
      '--import', 'tsx',
      path.resolve('src/index.ts'),
      ...args,
      '--api-key', 'test-key',
      '--base-url', 'http://127.0.0.1:9/v1',
      '--model', 'qa-mock-model',
    ], {
      cwd: process.cwd(),
      env: { ...env, CODEBUDDY_DISABLE_MCP: 'true', LOG_LEVEL: 'error', NO_COLOR: '1', HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let killed = false;
    child.stdout.resume();
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, 60_000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      resolve({ exitCode, killed, stderr });
    });
  });
}

describe('non-interactive run without a usable prompt', () => {
  it('fails fast on an empty -p', async () => {
    const result = await runWithoutTerminal(['-p', '']);
    expect(result.killed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/-p|--prompt/);
    expect(result.stderr).toContain('No prompt');
  }, 90_000);

  it('fails fast on a positional message', async () => {
    const result = await runWithoutTerminal(['explain this please']);
    expect(result.killed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Interactive mode requires a terminal');
  }, 90_000);
});
