/**
 * Text received from a channel must reach external programs as one argument,
 * never as shell source. Real child processes, harmless marker files.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnhancedCommands } from '../../../src/channels/pro/enhanced-commands.js';
import { ComputerOS } from '../../../src/interpreter/computer/os.js';
import { SystemControl } from '../../../src/desktop-automation/system-control.js';
import { EdgeTTSProvider } from '../../../src/talk-mode/providers/edge-tts.js';
import { makeTmpDir, removeTestDir } from '../../helpers/tmp.js';

/** Recorder: writes its own arguments (NUL separated) next to itself. */
const recorder = (output: string) => [
  '#!/bin/sh',
  'printf \'%s\\0\' "$@" >> "$(dirname "$0")/$(basename "$0").args"',
  `printf '%s' '${output}'`,
].join('\n');

// The fake programs are POSIX scripts: Windows cannot execute them without a shell.
describe.skipIf(process.platform === 'win32')('received text stays an argument', () => {
  let dir: string;
  let marker: string;
  let previousCwd: string;

  const program = (name: string, output = ''): void => {
    fs.writeFileSync(path.join(dir, 'bin', name), recorder(output), { mode: 0o755 });
  };
  const received = (name: string): string[] => {
    const file = path.join(dir, 'bin', `${name}.args`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\0').slice(0, -1) : [];
  };

  beforeEach(() => {
    dir = makeTmpDir('received-text-');
    marker = path.join(dir, 'marker');
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'repo'));
    vi.stubEnv('PATH', `${path.join(dir, 'bin')}${path.delimiter}${process.env.PATH}`);
    previousCwd = process.cwd();
    process.chdir(path.join(dir, 'repo'));
    const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
    git(...identity, 'commit', '-q', '--allow-empty', '-m', 'one');
    git('checkout', '-q', '-b', 'feat/x');
    fs.writeFileSync('added.txt', 'x\n');
    git('add', 'added.txt');
    git(...identity, 'commit', '-q', '-m', 'two');
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    removeTestDir(dir);
  });

  it('refuses a pull request reference that is not a number', () => {
    program('gh', '{}');
    const commands = new EnhancedCommands();
    for (const value of [`1;touch\${IFS}${marker};`, `$(touch\${IFS}${marker})`, '--web']) {
      const result = commands.handlePR('chat', value);
      expect(fs.existsSync(marker)).toBe(false);
      expect(result.success).toBe(false);
    }
    expect(received('gh')).toEqual([]);
  });

  it('still shows a pull request by number', () => {
    program('gh', '{"title":"Fix","state":"OPEN","author":{"login":"a"},"url":"u"}');
    const result = new EnhancedCommands().handlePR('chat', '42');
    expect(result).toMatchObject({ success: true, data: { number: '42', title: 'Fix' } });
    expect(received('gh').slice(0, 3)).toEqual(['pr', 'view', '42']);
  });

  it('refuses a branch name that carries a redirection or an option', () => {
    const commands = new EnhancedCommands();
    for (const value of [`HEAD>${marker}`, `HEAD\${IFS}--output=${marker}`, `--output=${marker}`]) {
      commands.handleBranch('chat', value);
      expect(fs.existsSync(marker), value).toBe(false);
    }
    expect(commands.handleBranch('chat', `--output=${marker}`).success).toBe(false);
  });

  it('still compares a real branch', () => {
    const result = new EnhancedCommands().handleBranch('chat', 'feat/x');
    expect(result).toMatchObject({
      success: true,
      data: { branch: 'feat/x', mainBranch: 'main', commitsAhead: '1', commitsBehind: '0' },
    });
    expect(result.success && result.data.diffStat).toContain('added.txt');
  });

  it('gives spoken text to edge-tts unchanged', async () => {
    program('edge-tts', '[]');
    const provider = new EdgeTTSProvider();
    await provider.initialize({ provider: 'edge', enabled: true, priority: 1 });
    const text = `bonjour; touch ${marker}; "l'ami"`;
    await provider.synthesize(text);
    await provider.shutdown();
    expect(fs.existsSync(marker)).toBe(false);
    expect(received('edge-tts')).toContain(text);
  });

  // The Windows and macOS branches, run here with recorders in place of the system programs.
  const on = <T extends object>(platform: string, target: T): T => Object.assign(target, { platform });

  it('gives an application name and its arguments to macOS unchanged', async () => {
    program('open');
    const name = `App"; touch ${marker}; "`;
    await on('darwin', new ComputerOS()).launchApp(name, [`$(touch ${marker})`]);
    expect(fs.existsSync(marker)).toBe(false);
    expect(received('open')).toEqual(['-a', name, `$(touch ${marker})`]);
  });

  it('never puts received text in a PowerShell command', async () => {
    fs.writeFileSync(path.join(dir, 'bin', 'powershell'), [
      '#!/bin/sh', 'printf \'%s\\0\' "$@" >> "$0.args"', 'env -0 >> "$0.env"',
    ].join('\n'), { mode: 0o755 });
    program('start');
    const text = `prix "$(touch ${marker})" \`touch ${marker}\` & touch ${marker}`;
    await on('win32', new ComputerOS()).notify('titre', text);
    await on('win32', new SystemControl()).notify({ title: 'titre', body: text });
    await on('win32', new ComputerOS()).open(text);
    expect(fs.existsSync(marker)).toBe(false);
    const args = received('powershell');
    const scripts = args.flatMap((arg, i) => args[i - 1] === '-EncodedCommand' ? [Buffer.from(arg, 'base64').toString('utf16le')] : []);
    expect(scripts).toHaveLength(3);
    expect(scripts.join('\n')).not.toContain('touch');
    const environment = fs.readFileSync(path.join(dir, 'bin', 'powershell.env'), 'utf8').split('\0');
    expect(environment.filter((line) => line.endsWith(`=${text}`))).toHaveLength(3);
  });

  it.runIf(process.platform === 'linux')('gives notification text to notify-send unchanged', async () => {
    program('notify-send');
    const text = `prix "$(touch ${marker})" \`touch ${marker}\``;
    await new ComputerOS().notify('titre', text);
    await new SystemControl().notify({ title: 'titre', body: text });
    expect(fs.existsSync(marker)).toBe(false);
    expect(received('notify-send').filter((arg) => arg === text)).toHaveLength(2);
  });
});
