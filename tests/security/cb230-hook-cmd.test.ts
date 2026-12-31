import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  spawn: spawnMock,
}));
// This test simulates win32 command quoting. Git for Windows is exercised natively
// in the admission bench, not by changing process.platform on a Unix runner.
vi.mock('../../src/security/tracked-secret-shell.js', () => ({
  trackedSecretShellRefusal: vi.fn(async () => undefined),
}));
import { UserHooksManager } from '../../src/hooks/user-hooks.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); spawnMock.mockReset(); });

describe('F4 cmd command preparation (simulated Windows, no cmd execution)', () => {
  it.each([undefined, 'C:\\Windows\\System32\\cmd.exe'])('transmet l’entrée hostile par l’environnement et stdin, sans l’insérer dans cmd (ComSpec=%s)', async (comSpec) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    // Exercise the same compiler-free Windows path on every host.
    vi.stubEnv('SystemRoot', os.homedir());
    vi.stubEnv('ComSpec', comSpec);
    vi.stubEnv('OPENAI_API_KEY', 'audit-fixture-key');
    const dir = path.join(os.homedir(), '.codebuddy');
    fs.mkdirSync(dir, { recursive: true });
    const command = 'node hook-helper.cjs $TOOL_INPUT';
    fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ type: 'command', command }] } }));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
    });
    spawnMock.mockImplementation(() => { setImmediate(() => child.emit('close', 0)); return child; });
    const toolInput = { note: '& echo injected | more %PATH% !PATH! $(touch canary) "\'' };
    const result = await new UserHooksManager(os.homedir()).executeHooks('SessionStart', { toolInput });
    expect(result.allowed).toBe(true);
    expect(spawnMock).toHaveBeenCalledOnce();
    const [shell, argv, options] = spawnMock.mock.calls[0]!;
    expect(shell).toBe(comSpec ?? 'cmd.exe');
    expect(argv).toEqual(['/d', '/v:off', '/s', '/c', `"${command}"`]);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(argv.join(' ')).not.toContain('injected');
    expect(options.env.TOOL_INPUT).toBe(JSON.stringify(toolInput));
    expect(options.env.OPENAI_API_KEY).toBeUndefined();
    expect(JSON.parse(child.stdin.read().toString()).toolInput).toEqual(toolInput);
  });
});
