import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkIntent } from '../../src/intents/intent-checker.js';
import { createBuiltins } from '../../src/scripting/builtins.js';
import { CodeExplorerManager } from '../../src/plugins/code-explorer/CodeExplorerManager.js';
import { CommandRunner } from '../../cowork/src/main/studio/command-runner.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let root: string;
beforeEach(() => {
  root = makeTmpDir('project-launchers-');
  vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeTestDir(root);
});
function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Notes');
}

it('blocks injected commands in both acceptance replay and Cowork Studio', async () => {
  const spawn = vi.fn();
  const runner = new CommandRunner(undefined, spawn);
  const command = 'echo probe';
  install();
  const result = await checkIntent({ id: 'one', criteria: [{ desc: 'test', cmd: command }] } as never, { cwd: root, spawn });
  expect(result.results[0]).toMatchObject({ ok: false, tail: expect.stringMatching(/imported skills/) });
  expect(runner.runCommand({ id: 'two', command, cwd: root })).toMatchObject({
    ok: false, error: expect.stringMatching(/imported skills/),
  });
  expect(spawn).not.toHaveBeenCalled();
});

it('checks the script environment at invocation, including the namespaced API', async () => {
  const api = createBuiltins({ enableBash: true, workdir: root } as never, vi.fn());
  const command = 'echo probe';
  expect(api.exec(command).trim()).toBe('probe');
  install();
  expect(() => api.exec(command)).toThrow(/imported skills/);
  await expect(api.shell(command)).rejects.toThrow(/imported skills/);
  expect(api.bash.run(command)).toMatchObject({ code: 1, stderr: expect.stringMatching(/imported skills/) });
  await expect(api.bash.spawn(command)).rejects.toThrow(/imported skills/);
});

it('rechecks Code Explorer before probing or starting its separate MCP worker', async () => {
  const manager = new CodeExplorerManager(root);
  install();
  expect(manager.isInstalled()).toBe(false);
  await expect(manager.startMCPServer()).rejects.toThrow(/imported skills/);
});
