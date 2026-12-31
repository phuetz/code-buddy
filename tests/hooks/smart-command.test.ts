import fs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import * as guard from '../../src/security/tracked-secret-shell.js';
import * as config from '../../src/hooks/project-hook-config.js';
import { HookSystem } from '../../src/hooks/hook-system.js';
import { HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import { SmartHookRunner } from '../../src/hooks/smart-hooks.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const initial = process.cwd();
let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(initial);
  if (dir) removeTmpDir(dir);
  dir = undefined;
});

function useScript(source: string): string {
  dir = makeTmpDir('smart-command-');
  process.chdir(dir);
  fs.writeFileSync('show.cjs', source);
  return dir;
}

it('gives a script fixed arguments and the values as JSON, with the normal hook environment', async () => {
  vi.stubEnv('FIXTURE_PRIVATE_VALUE', 'fixture-marker');
  const input = { note: 'fixture "quoted" %value%', file: 'sample.ts' };
  useScript('console.log(JSON.stringify([process.argv[2],process.argv[3],process.env.HOOK_EVENT,' +
    'JSON.parse(process.env.HOOK_INPUT),Boolean(process.env.FIXTURE_PRIVATE_VALUE)]))');
  const result = await new SmartHookRunner().runHook({
    type: 'command', event: 'fixture', command: `"${process.execPath}" show.cjs "two words" fixed`,
  }, input);
  expect(result.ok, result.reason).toBe(true);
  expect(JSON.parse(result.output!)).toEqual(['two words', 'fixed', 'fixture', input, false]);
});

it.each(['system', 'lifecycle'])('passes the same limited JSON context to %s on every platform', async kind => {
  const cwd = process.env.HOME!;
  const input = { file: 'app/[id]/page.tsx', command: 'echo "fixture" && echo done' };
  const hook = { type: 'pre-bash' as const, enabled: true, name: 'probe', timeout: 5000, failOnError: true,
    command: `"${process.execPath}" -e "console.log(process.env.HOOK_INPUT)"` };
  const system = new HookSystem(cwd);
  system.addHook(hook);
  const lifecycle = new HooksManager(cwd, { enabled: true, hooks: [hook] });
  const results = kind === 'system'
    ? await system.executeHooks('pre-bash', { ...input, files: [input.file], oldContent: 'fixture-marker' })
    : await lifecycle.executeHooks('pre-bash', { ...input, content: 'fixture-marker' });
  const result = results.find(item => item.output?.trim());
  expect(result?.success, result?.error).toBe(true);
  const expected = kind === 'system' ? { ...input, files: [input.file] } : input;
  expect(JSON.parse(result!.output!)).toEqual(expected);

  // Select the POSIX branch, then restore the native platform before Node
  // chooses its shell. Keep the real environment policy and child process.
  if (process.platform !== 'win32') return;
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const restore = () => Object.defineProperty(process, 'platform', descriptor);
  const original = config.buildHookEnv;
  const env = vi.spyOn(config, 'buildHookEnv').mockImplementationOnce(() => {
    restore();
    return original();
  });
  const selectPosix = () => Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
  // Only after the real check: under a false platform it cannot find git.exe,
  // so it refuses every hook of a real repository.
  const check = guard.trackedSecretShellRefusal;
  const policy = vi.spyOn(guard, 'trackedSecretShellRefusal').mockImplementationOnce(async cwd => {
    const refusal = await check(cwd);
    selectPosix();
    return refusal;
  });
  try {
    const posix = kind === 'system'
      ? await system['executeHook'](hook, { ...input, files: [input.file], oldContent: 'fixture-marker' })
      : await lifecycle['executeCommand'](hook.command, {
        type: 'pre-bash', workingDirectory: cwd, timestamp: new Date(), ...input, content: 'fixture-marker',
      }, hook.timeout);
    expect(env).toHaveBeenCalledOnce();
    expect(posix.success, posix.error).toBe(true);
    expect(JSON.parse(posix.output!)).toEqual(expected);
  } finally {
    restore();
    env.mockRestore();
    policy.mockRestore();
  }
});
