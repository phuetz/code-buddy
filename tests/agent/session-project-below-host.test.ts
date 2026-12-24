/**
 * A server or Cowork started in a folder of projects opens a session on one of
 * them. The other projects are outside that session. `cd` in a session opened on
 * the host directory is another case: it only moves the starting point.
 *
 * The folders are below `tmp/` of the repository and not in the system temporary
 * directory: that one may be read by every session, so nothing would be proved.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { runDetachedFromTurn, runWithTurnSignal, bindTurnSignal } from '../../src/utils/turn-cancellation.js';
import {
  getWorkspaceIsolation, resetWorkspaceIsolation, scopedSessionDirectory, validateWorkspacePath,
} from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

let parent: string;
let a: string;
let b: string;
let before: string;
let handler: ToolHandler;
type Result = { success: boolean; error?: string; output?: string };

beforeEach(() => {
  resetWorkspaceIsolation();
  before = process.cwd();
  parent = fs.realpathSync(makeTmpDir('parent-', repoScratchRoot(before)));
  a = path.join(parent, 'projet-a');
  b = path.join(parent, 'projet-b');
  for (const dir of [a, path.join(a, 'sous'), b]) fs.mkdirSync(dir);
  for (const dir of [parent, a, b]) fs.writeFileSync(path.join(dir, `${path.basename(dir)}.md`), 'marqueur-commun');
  process.chdir(parent);
  getWorkspaceIsolation({ workspaceRoot: parent });
  vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  handler = new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn() } as never,
    repairCoordinator: { isRepairEnabled: () => false } as never,
  });
});
afterEach(async () => {
  process.chdir(before);
  vi.restoreAllMocks();
  resetWorkspaceIsolation();
  await removeTmpDirAsync(parent);
});

const run = (name: string, args: Record<string, unknown>) => handler.executeTool({
  id: `p-${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
}) as Promise<Result>;
const registry = () => (handler as unknown as {
  registry: { execute(name: string, input: Record<string, unknown>, context: { cwd: string }): Promise<Result> };
}).registry;
const readable = (file: string) => validateWorkspacePath(file, 'test', 'read').valid;

it('the folders of this test are not readable by everyone (witness)', () => {
  getWorkspaceIsolation({ workspaceRoot: a });
  expect(readable(path.join(b, 'projet-b.md'))).toBe(false);
});

describe('a session opened on a project below the host directory', () => {
  beforeEach(() => handler.setWorkingDirectory(a));

  it('list_directory, plan, codebase_replace, git and create_file work in the project', async () => {
    execFileSync('git', ['init', '-q', '-b', 'branche-a'], { cwd: a });
    expect((await run('list_directory', {})).output).toContain('projet-a.md');
    expect((await run('git', { operation: 'status' })).output).toContain('projet-a.md');
    for (const [name, args] of [
      ['plan', { action: 'init', goal: 'x' }],
      ['create_file', { path: 'neuf.txt', content: 'x' }],
      ['codebase_replace', { search_pattern: 'marqueur-commun', replacement: 'change' }],
    ] as const) {
      const result = await run(name, args);
      expect(result.success, result.error).toBe(true);
    }
    expect(fs.existsSync(path.join(a, 'PLAN.md'))).toBe(true);
    expect(fs.existsSync(path.join(a, 'neuf.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(a, 'projet-a.md'), 'utf8')).toBe('change');
    expect(fs.readFileSync(path.join(b, 'projet-b.md'), 'utf8')).toBe('marqueur-commun');
    expect(fs.readdirSync(parent).sort()).toEqual([`${path.basename(parent)}.md`, 'projet-a', 'projet-b'].sort());
  });

  it('the parent and the neighbour are out of reach', async () => {
    fs.symlinkSync(b, path.join(a, 'lien'));
    for (const dir of [b, '../projet-b', 'lien', parent, '..']) {
      const file = path.basename(path.resolve(a, dir) === parent ? parent : b);
      const target = path.join(dir, `${file}.md`);
      for (const [name, args] of [
        ['view_file', { path: target }],
        ['list_directory', { path: dir }],
        ['create_file', { path: path.join(dir, 'neuf.txt'), content: 'x' }],
        ['str_replace_editor', { path: target, old_str: 'marqueur', new_str: 'x' }],
        ['find_bugs', { path: target }],
      ] as const) {
        const result = await run(name, args);
        expect(result.success, `${name} ${target}`).toBe(false);
      }
    }
    expect(fs.readdirSync(b)).toEqual(['projet-b.md']);
    expect(fs.readFileSync(path.join(b, 'projet-b.md'), 'utf8')).toBe('marqueur-commun');
  });

  it('cd below the project keeps the whole project, and no more', async () => {
    expect((await run('bash', { command: 'cd sous' })).success).toBe(true);
    expect((await run('view_file', { path: '../projet-a.md' })).success).toBe(true);
    expect((await run('view_file', { path: '../../projet-b/projet-b.md' })).success).toBe(false);
  });

  it('a delegate without a worktree keeps the project of its parent', async () => {
    await run('bash', { command: 'cd sous' });
    const { executeTool } = (handler as unknown as {
      openSubagentWorkspace(cwd: string): { executeTool(call: unknown): Promise<Result> };
    }).openSubagentWorkspace(path.join(a, 'sous'));
    const view = (file: string) => executeTool({ id: file, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: file }) } });
    expect((await view('../projet-a.md')).success).toBe(true);
    expect((await view('../../projet-b/projet-b.md')).success).toBe(false);
  });

  it('a restored session does not keep the root of the previous one', async () => {
    handler.restoreWorkingDirectory(path.join(b, '.'), b);
    expect((await run('view_file', { path: 'projet-b.md' })).success).toBe(true);
    expect((await run('view_file', { path: path.join(a, 'projet-a.md') })).success).toBe(false);
  });
});

describe('a session opened on the host directory, then moved by cd', () => {
  beforeEach(async () => {
    expect((await run('bash', { command: 'cd projet-a' })).success).toBe(true);
  });

  it('tools work in the current directory', async () => {
    expect((await run('list_directory', {})).output).toContain('projet-a.md');
    expect((await run('plan', { action: 'init', goal: 'x' })).success).toBe(true);
    expect(fs.existsSync(path.join(a, 'PLAN.md'))).toBe(true);
    expect(fs.existsSync(path.join(parent, 'PLAN.md'))).toBe(false);
    expect((await run('find_bugs', { path: 'projet-a.md' })).success).toBe(true);
  });

  it('`../` stays inside the same project', async () => {
    expect((await run('view_file', { path: '../projet-b/projet-b.md' })).success).toBe(true);
    expect((await run('list_directory', { path: '..' })).output).toContain('projet-b');
    const written = await run('create_file', { path: '../projet-b/neuf.txt', content: 'x' });
    expect(written.success, written.error).toBe(true);
  });
});

describe('a call to the registry without ToolHandler', () => {
  it('works in the directory of its context, and only there', async () => {
    const list = await registry().execute('list_directory', {}, { cwd: a });
    expect(list.output).toContain('projet-a.md');
    const plan = await registry().execute('plan', { action: 'init', goal: 'x' }, { cwd: a });
    expect(plan.success, plan.error).toBe(true);
    expect(fs.existsSync(path.join(a, 'PLAN.md'))).toBe(true);
    expect(fs.existsSync(path.join(parent, 'PLAN.md'))).toBe(false);
    expect((await registry().execute('list_directory', { path: b }, { cwd: a })).success).toBe(false);
    expect((await registry().execute('find_bugs', { path: '../projet-b/projet-b.md' }, { cwd: a })).success).toBe(false);
  });
});

describe('two sessions in the same process', () => {
  const inside = <T>(root: string, work: () => T): T => getWorkspaceIsolation().sessionScope(root, root)(work);

  it('one opened from the other does not inherit its files', () => {
    inside(a, () => {
      expect(readable(path.join(a, 'projet-a.md'))).toBe(true);
      inside(b, () => {
        expect(readable(path.join(b, 'projet-b.md'))).toBe(true);
        expect(readable(path.join(a, 'projet-a.md'))).toBe(false);
      });
    });
  });

  it('detached work leaves the session, queued work keeps its own', async () => {
    const turn = new AbortController();
    let queued: (() => string | undefined) | undefined;
    const later = inside(a, () => runWithTurnSignal(turn.signal, () => {
      queued = bindTurnSignal(() => scopedSessionDirectory());
      return runDetachedFromTurn(() => new Promise<string | undefined>(resolve => setTimeout(() => resolve(scopedSessionDirectory()), 10)));
    }));
    expect(await later).toBeUndefined();
    expect(inside(b, () => queued!())).toBe(a);
    expect(bindTurnSignal(() => scopedSessionDirectory())()).toBeUndefined();
  });

  it('a scheduled command remembers the directory it was asked for', async () => {
    const { executeCronjobTool } = await import('../../src/tools/cronjob-tool.js');
    const { getCronScheduler, resetCronScheduler } = await import('../../src/scheduler/cron-scheduler.js') as never as {
      getCronScheduler(config: unknown): { listJobs(): Array<{ id: string }>; removeJob(id: string): Promise<unknown> }; resetCronScheduler(): Promise<void>;
    };
    await resetCronScheduler();
    const scheduler = getCronScheduler({ persistPath: path.join(parent, 'jobs.json'), historyPath: path.join(parent, 'runs') });
    const result = await getWorkspaceIsolation().sessionScope(parent, a)(() => executeCronjobTool({
      action: 'create', name: 'x', every: '3600000', command: { executable: 'node', args: ['-v'] },
    } as never));
    expect(result.success, result.error).toBe(true);
    expect(JSON.stringify(scheduler.listJobs())).toContain(JSON.stringify(a));
    for (const job of scheduler.listJobs()) await scheduler.removeJob(job.id);
    await resetCronScheduler();
  });
});
