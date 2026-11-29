import { afterEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { runInteractiveShell } from '../../src/ui/interactive-shell-handoff.js';

vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), spawnSync: vi.fn() }));
vi.mock('../../src/utils/shell-configuration.js', () => ({ getShellConfiguration: () => ({ executable: 'bash', shell: 'bash' }) }));
afterEach(() => vi.restoreAllMocks());

it('gives the terminal to a real child and restores raw input after exit', async () => {
  const raw = vi.fn();
  const pause = vi.fn();
  const resume = vi.fn();
  const stdin = { isTTY: true, isRaw: true, isPaused: () => false, pause, resume, setRawMode: raw };
  vi.mocked(spawnSync).mockReturnValue({ status: 0 } as ReturnType<typeof spawnSync>);
  expect((await runInteractiveShell('printf marker', stdin, { isTTY: true })).success).toBe(true);
  expect(spawnSync).toHaveBeenCalledWith('bash', ['-c', 'printf marker\nexec bash --noprofile --norc -i'], expect.objectContaining({ stdio: 'inherit' }));
  expect(pause).toHaveBeenCalled();
  expect(raw.mock.calls).toEqual([[false], [true]]);
  expect(resume).toHaveBeenCalled();
});

it('refuses a headless shell instead of reporting a successful handoff', async () => {
  const stdin = { isTTY: false } as NodeJS.ReadStream;
  expect(await runInteractiveShell(undefined, stdin)).toMatchObject({ success: false });
});
