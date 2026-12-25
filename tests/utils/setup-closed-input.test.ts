import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

// `--import` takes a URL: a Windows path would be read as the protocol `d:`.
const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href;

it.each(['', '\n'])('fails --setup on EOF without writing settings (%#)', input => {
  const home = mkdtempSync(join(tmpdir(), 'setup-eof-'));
  try {
    const result = spawnSync(process.execPath, [
      '--import', TSX_LOADER, resolve('src/cli-boot.ts'), '--setup',
    ], {
      cwd: home, encoding: 'utf8', input, timeout: 20000,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, CODEBUDDY_LOCAL_ONLY: 'true' },
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain('Interactive Setup');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Nothing was saved: .*input.*closed/i);
    expect(existsSync(join(home, '.codebuddy/user-settings.json'))).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 25000);

it.each(['end', 'close', 'Ctrl+D', 'Ctrl+C'])('fails on %s during masked input without saving', signal => {
  const home = mkdtempSync(join(tmpdir(), 'setup-tty-'));
  try {
    const script = `
      import { PassThrough } from 'node:stream';
      const input = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode(on) {
          if (on && this.masked) setImmediate(() => {
            const event = process.env.TEST_EVENT;
            if (event === 'end') this.end();
            else if (event === 'close') this.destroy();
            else this.write(event === 'Ctrl+D' ? '\\x04' : '\\x03');
          });
        }
      });
      Object.defineProperty(process, 'stdin', { value: input });
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text, ...args) => {
        if (String(text).includes('Base URL (press Enter')) setImmediate(() => input.write('\\r'));
        if (String(text).includes('Enter the API key')) input.masked = true;
        return write(text, ...args);
      };
    `;
    const result = spawnSync(process.execPath, [
      '--import', TSX_LOADER, '--import',
      'data:text/javascript,' + encodeURIComponent(script), resolve('src/cli-boot.ts'), '--setup',
    ], { cwd: home, encoding: 'utf8', timeout: 20000,
      env: { TEST_EVENT: signal, PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, CODEBUDDY_LOCAL_ONLY: 'true' } });
    expect(result.error).toBeUndefined();
    expect(result.stdout, result.stderr).toContain('Enter the API key');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Nothing was saved: .*input.*closed/i);
    expect(existsSync(join(home, '.codebuddy/user-settings.json'))).toBe(false);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 25000);

/** Runs `--setup` on a saved profile, pressing Enter at every question (or giving `answers`). */
function setupWithEnter(settings: object, answers: Record<string, string> = {}): { status: number | null; output: string; saved: unknown } {
  const home = mkdtempSync(join(tmpdir(), 'setup-enter-'));
  try {
    const file = join(home, '.codebuddy/user-settings.json');
    mkdirSync(join(home, '.codebuddy'));
    writeFileSync(file, JSON.stringify(settings));
    const script = `
      import { PassThrough } from 'node:stream';
      const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
      Object.defineProperty(process, 'stdin', { value: input });
      const answers = JSON.parse(process.env.TEST_ANSWERS);
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text, ...args) => {
        if (/: $/.test(String(text)) && String(text).trim()) {
          const answer = Object.entries(answers).find(([prompt]) => String(text).includes(prompt))?.[1] ?? '';
          setImmediate(() => input.write(answer + '\\r'));
        }
        return write(text, ...args);
      };
    `;
    const result = spawnSync(process.execPath, [
      '--import', TSX_LOADER, '--import',
      'data:text/javascript,' + encodeURIComponent(script), resolve('src/cli-boot.ts'), '--setup',
    ], { cwd: home, encoding: 'utf8', timeout: 20000,
      env: { TEST_ANSWERS: JSON.stringify(answers), PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, CODEBUDDY_LOCAL_ONLY: 'true' } });
    return { status: result.status, output: result.stdout + result.stderr, saved: JSON.parse(readFileSync(file, 'utf8')) };
  } finally { rmSync(home, { recursive: true, force: true }); }
}

it.each(['claude-cli', 'agy-cli'])('keeps the program %s when the address is left empty', provider => {
  const settings = { provider, model: `${provider}/default`, defaultModel: `${provider}/default` };
  const { status, output, saved } = setupWithEnter(settings);
  expect(status, output).toBe(0);
  expect(output).toContain(`Keeping ${provider}`);
  expect(output).not.toContain('Ignoring invalid baseURL');
  expect(output).not.toContain(`${provider}://local`);
  expect(saved).toEqual({ ...settings, theme: 'default' });
}, 25000);

it('keeps a program chosen after an address', () => {
  const settings = { provider: 'claude-cli', baseURL: 'https://api.x.ai/v1', model: 'claude-cli/default' };
  const { status, output, saved } = setupWithEnter(settings);
  expect(status, output).toBe(0);
  expect(output).toContain('Keeping claude-cli');
  expect(output).not.toContain('Enter the API key');
  expect(saved).toEqual({ ...settings, theme: 'default' });
}, 25000);

it.each([{}, { 'Base URL': 'https://api.openai.com/v1' }])('keeps the provider when its key is typed at its own address (%#)', answers => {
  const settings = { provider: 'openai', model: 'gpt-6.1-terra' };
  const { status, output, saved } = setupWithEnter(settings, { 'Enter the API key': 'test-key', 'Select model': 'gpt-6.1-terra', ...answers });
  expect(status, output).toBe(0);
  expect(saved).toMatchObject(settings);
}, 25000);

it('leaves a program for the address the user gives', () => {
  const { status, output, saved } = setupWithEnter({ provider: 'claude-cli', model: 'claude-cli/default' },
    { 'Base URL': 'http://127.0.0.1:23456/v1', 'Select model': 'served' });
  expect(status, output).toBe(0);
  expect(saved).toEqual({ baseURL: 'http://127.0.0.1:23456/v1', model: 'served', theme: 'default' });
}, 25000);

it('keeps the model already chosen at the same address', () => {
  const settings = { provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'custom:8b', defaultModel: 'custom:8b' };
  const { status, output, saved } = setupWithEnter(settings);
  expect(status, output).toBe(0);
  expect(output).toContain('press Enter to keep custom:8b');
  expect(saved).toEqual({ ...settings, theme: 'default' });
}, 25000);

it('offers to keep the model that answers there, not one left by another provider', () => {
  const settings = { provider: 'openai', model: 'gemini-2.5-pro', providerModels: { openai: 'gpt-6.2-sol' } };
  const { status, output, saved } = setupWithEnter(settings, { 'Enter the API key': 'test-key' });
  expect(status, output).toBe(0);
  expect(output).toContain('press Enter to keep gpt-6.2-sol');
  expect(saved).toMatchObject(settings);
}, 25000);
