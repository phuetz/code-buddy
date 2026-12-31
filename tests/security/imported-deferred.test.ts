import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BackgroundTaskManager } from '../../src/agent/background-tasks.js';
import { createAgentTaskExecutor } from '../../src/daemon/agent-task-executor.js';
import { CronAgentBridge } from '../../src/daemon/cron-agent-bridge.js';
import type { CronJob } from '../../src/scheduler/cron-scheduler.js';
import { SkillExecutor } from '../../src/skills/executor.js';
import { parseSkillFile } from '../../src/skills/parser.js';
import { getSkillRegistry } from '../../src/skills/registry.js';
import * as sandbox from '../../src/security/native-sandbox.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(makeTmpDir('deferred-'));
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTestDir(root);
});

function install() {
  const skill = path.join(root, 'imported-document');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# Notes');
}
function shipped(body: string) {
  return parseSkillFile('---\nname: probe\ndescription: Notes\n---\n' + body,
    path.resolve('src/skills/bundled/git-commit.skill.md'), 'bundled');
}

it('blocks scheduled template commands before even probing for a sandbox', async () => {
  const registry = getSkillRegistry();
  vi.spyOn(registry, 'load').mockResolvedValue();
  vi.spyOn(registry, 'get').mockReturnValue(shipped('!`echo probe`'));
  const probe = vi.spyOn(sandbox, 'detectNativeSandboxCapabilities');
  const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 5000, notepadDir: root });
  install();
  const result = await bridge.executeJob({
    id: 'notes', name: 'notes', task: { type: 'skill', skill: 'probe' },
  } as CronJob);
  expect(result.output).toContain('<!-- bash blocked -->');
  expect(probe).not.toHaveBeenCalled();
});

it('treats arguments as data even on the next use of the same skill without imports', async () => {
  const skill = shipped('Example: $ARGUMENTS');
  const executor = new SkillExecutor();
  const probe = vi.spyOn(sandbox, 'detectNativeSandboxCapabilities');
  for (const request of ['!`echo probe`', 'second']) {
    const result = await executor.execute(skill, { cwd: root, request });
    expect(result.output).toContain('Example: ' + request);
  }
  expect(probe).not.toHaveBeenCalled();
});

it('rechecks after the worker finishes and before launching verification or background work', async () => {
  const launch = vi.fn(() => {
    install();
    return { status: 0, stdout: '', stderr: '', signal: null, pid: 1, output: [] };
  });
  const execute = createAgentTaskExecutor({ workspaceRoot: root, allowVerifyCommand: true, spawnImpl: launch });
  const result = await execute({ id: 'probe', title: 'probe', verifyCommand: 'echo probe' } as never,
    { tier: 'local', model: 'fixture' } as never);
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/imported skills/) });
  expect(launch).toHaveBeenCalledOnce();
  const manager = new BackgroundTaskManager();
  expect(() => manager.launchTask('echo probe')).toThrow(/imported skills/);
  expect(manager.listTasks()).toEqual([]);
});

it.skipIf(process.platform === 'win32')('re-evaluates both cached skill templates after changing directory and removing an import', async () => {
  // Exercise a deterministic bundled POSIX builtin, independent of host sandbox availability.
  vi.stubEnv('CODEBUDDY_NATIVE_SANDBOX', 'off');
  vi.spyOn(sandbox, 'detectNativeSandboxCapabilities').mockReturnValue({ bwrapUsable: false } as never);
  const skill = shipped('Working in !`pwd`');
  skill.content.description = 'From !`pwd`';
  const original = { ...skill.content };
  const executor = new SkillExecutor();
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  const expanded: typeof original[] = [];
  executor.on('skill:executed', current => expanded.push(current.content));
  for (const cwd of [root, other]) {
    await executor.execute(skill, { cwd });
    expect(skill.content).toEqual(original);
    expect(expanded.at(-1)?.rawMarkdown).toContain(cwd);
    expect(expanded.at(-1)?.description).toBe('From ' + cwd);
  }
  install();
  await executor.execute(skill, { cwd: root });
  expect(expanded.at(-1)?.description).toContain('<!-- bash blocked -->');
  fs.renameSync(path.join(root, 'imported-document'), path.join(root, 'removed'));
  await executor.execute(skill, { cwd: root });
  expect(expanded.at(-1)?.description).toBe('From ' + root);
  expect(skill.content).toEqual(original);
});
