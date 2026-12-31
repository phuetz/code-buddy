/**
 * E1-F7: `buddy onboard` only ever printed "ollama serve" when Ollama was
 * absent. It now offers the install — default No, never sudo, never an
 * administrator elevation, never a licence accepted for the user.
 */
import { describe, it, expect, vi } from 'vitest';
import { planOllamaInstall, offerOllamaInstall } from '../../src/wizard/ollama-install.js';

const on = (...names: string[]) => (name: string) => (names.includes(name) ? `/usr/bin/${name}` : undefined);

describe('planOllamaInstall', () => {
  it('uses Homebrew when present (macOS or Linux), which never runs as root', () => {
    expect(planOllamaInstall('darwin', on('brew'))).toEqual({ kind: 'run', command: 'brew', args: ['install', 'ollama'], label: 'brew install ollama' });
    expect(planOllamaInstall('linux', on('brew'))).toMatchObject({ kind: 'run', command: 'brew' });
  });

  it('uses winget with --scope user on Windows, without accepting agreements for the user', () => {
    const plan = planOllamaInstall('win32', on('winget'));
    expect(plan).toMatchObject({ kind: 'run', command: 'winget' });
    const args = plan.kind === 'run' ? plan.args : [];
    expect(args).toEqual(['install', '--id', 'Ollama.Ollama', '--exact', '--scope', 'user']);
    expect(args.join(' ')).not.toMatch(/accept/);
  });

  it('only shows instructions when no non-elevating installer exists', () => {
    expect(planOllamaInstall('linux', on())).toMatchObject({ kind: 'manual', instruction: expect.stringContaining('sudo') });
    expect(planOllamaInstall('darwin', on())).toMatchObject({ kind: 'manual' });
    expect(planOllamaInstall('win32', on('brew'))).toMatchObject({ kind: 'manual' });
  });
});

describe('offerOllamaInstall', () => {
  it('says nothing when ollama is already installed', async () => {
    const question = vi.fn();
    const run = vi.fn();
    const log = vi.fn();
    expect(await offerOllamaInstall(question, { platform: 'darwin', findExecutable: on('ollama', 'brew'), run, log })).toBe('already-installed');
    expect(question).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('default answer is No: nothing runs', async () => {
    const run = vi.fn();
    const question = vi.fn().mockResolvedValue('');
    expect(await offerOllamaInstall(question, { platform: 'darwin', findExecutable: on('brew'), run, log: vi.fn() })).toBe('declined');
    expect(question.mock.calls[0]?.[0]).toContain('brew install ollama');
    expect(question.mock.calls[0]?.[1]).toBe('n');
    expect(run).not.toHaveBeenCalled();
  });

  it('yes runs exactly the planned command and reports the result', async () => {
    const run = vi.fn().mockResolvedValue(0);
    const log = vi.fn();
    expect(await offerOllamaInstall(async () => 'y', { platform: 'darwin', findExecutable: on('brew'), run, log })).toBe('installed');
    expect(run).toHaveBeenCalledWith('brew', ['install', 'ollama']);
    expect(log.mock.calls.flat().join('\n')).toContain('ollama serve');
    expect(log.mock.calls.flat().join('\n')).toContain('ollama pull <model>');
    log.mockClear();
    expect(await offerOllamaInstall(async () => 'y', { platform: 'darwin', findExecutable: on('brew'), run, log, suggestedModel: 'local-test-model' })).toBe('installed');
    expect(log.mock.calls.flat().join('\n')).toContain('ollama pull local-test-model');

    run.mockResolvedValue(1);
    expect(await offerOllamaInstall(async () => 'yes', { platform: 'darwin', findExecutable: on('brew'), run, log })).toBe('failed');
  });

  it('on Linux without brew prints the instruction and asks nothing', async () => {
    const question = vi.fn();
    const run = vi.fn();
    const log = vi.fn();
    expect(await offerOllamaInstall(question, { platform: 'linux', findExecutable: on(), run, log })).toBe('instructions');
    expect(question).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(log.mock.calls[0]?.[0]).toContain('https://ollama.com/download/linux');
  });
});
