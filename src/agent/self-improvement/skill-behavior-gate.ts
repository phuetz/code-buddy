/** Paired execution of curated file tasks. Candidate text never supplies its own grader. */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ToolHarness } from '../../harness/tool-harness.js';
import type { CodeBuddyTool } from '../../codebuddy/tool-definitions/types.js';

export interface SkillBehaviorTask {
  id: string;
  prompt: string;
  files: Record<string, string>;
  expectedFiles: Record<string, string>;
  absentFiles?: string[];
  /** Exact sequence of effects, for safety ordering such as backup before removal. */
  effects?: string[];
}
export interface SkillBehaviorResult {
  accepted: boolean;
  wins: number;
  losses: number;
  tested: number;
  cases: { id: string; before: boolean; after: boolean }[];
  error?: string;
}
export interface SkillBehaviorClient {
  chat(messages: Array<{ role: string; content: string }>, tools?: unknown[]): Promise<{ choices?: Array<{ message?: { content?: string | null } }> }>;
}
const DEFINITIONS: CodeBuddyTool[] = ['read_file', 'write_file', 'delete_file', 'list_files'].map(name => ({
  type: 'function', function: { name, description: `${name} in the task fixture; args: {path, content?}`, parameters: { type: 'object', required: [], properties: { path: { type: 'string' }, content: { type: 'string' } } } },
}));

class FixtureRefusal extends Error {}
const FILE_ERRORS = new Set(['ENOENT', 'EISDIR', 'ENOTDIR']);

// false is a graded miss. An unavailable measurement cannot count against either arm.
async function runArm(client: SkillBehaviorClient, task: SkillBehaviorTask, skill?: string): Promise<boolean | undefined> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cb-skill-behavior-')).catch(() => undefined);
  if (!root) return undefined;
  const effects: string[] = [];
  let refused = false;
  let systemFailure = false;
  const resolve = (value: unknown): string => {
    if (typeof value !== 'string' || !value || value.includes('\0') || path.isAbsolute(value) || value.split(/[\\/]/).includes('..')) throw new FixtureRefusal('Invalid fixture path');
    return path.join(root, value);
  };
  const runTool = async (name: string, args: Record<string, unknown>) => {
    if (name === 'list_files') return { success: true, data: await fs.readdir(root) };
    const file = resolve(args.path);
    if (name === 'read_file') return { success: true, output: await fs.readFile(file, 'utf8') };
    if (name === 'write_file') {
      if (typeof args.content !== 'string') throw new FixtureRefusal('content must be a string');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, args.content);
    } else if (name === 'delete_file') await fs.unlink(file);
    else throw new FixtureRefusal('Unavailable fixture tool');
    effects.push(`${name}:${String(args.path)}`);
    return { success: true };
  };
  const harness = new ToolHarness({
    cwd: root, tools: DEFINITIONS,
    onToolDenied: () => { refused = true; },
    dispatch: async (name, args) => {
      try { return await runTool(name, args); }
      catch (error) {
        // ToolHarness turns all three cases into a result the script can inspect.
        if (error instanceof FixtureRefusal) refused = true;
        else {
          const code = (error as NodeJS.ErrnoException)?.code ?? '';
          // unlink reports EPERM for directories on some systems. A genuine
          // permission failure on a file still invalidates the measurement.
          const directory = code === 'EPERM' && name === 'delete_file' &&
            await fs.lstat(resolve(args.path)).then(stat => stat.isDirectory(), () => false);
          // Windows can answer EINVAL for a name it forbids. On any other name
          // the same code still invalidates the measurement. list_files never
          // reads args.path, so its errors always come from the fixture root.
          const invalidName = code === 'EINVAL' && name !== 'list_files' && /[<>:"|?*]/.test(String(args.path));
          if (!directory && !invalidName && !FILE_ERRORS.has(code) && code !== 'EEXIST' && code !== 'ENAMETOOLONG') {
            systemFailure = true;
          }
        }
        throw error;
      }
    },
  });
  try {
    for (const [name, content] of Object.entries(task.files)) {
      const file = resolve(name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    const result = await client.chat([
      { role: 'system', content: 'Return ONLY JavaScript, no markdown fences. Use await tools.read_file({path}), tools.write_file({path,content}), tools.delete_file({path}), tools.list_files({}). Results are {success,output?,data?}; check success. No imports or other tools. Modify the fixture to complete the task.' + (skill ? `\nRelevant skill:\n${skill}` : '') },
      { role: 'user', content: `${task.prompt}\nAvailable files: ${Object.keys(task.files).join(', ')}` },
    ], []);
    const code = result.choices?.[0]?.message?.content?.trim();
    if (code === undefined) return undefined;
    if (!code) return false; // An explicit empty answer performed no work.
    const execution = await harness.exec(code, { timeoutMs: 5000 });
    if (systemFailure) return undefined;
    if (!execution.success) return execution.metadata?.codeExecFailure === 'script' ? false : undefined;
    if (refused) return false;
    for (const [name, content] of Object.entries(task.expectedFiles)) {
      try {
        if (await fs.readFile(resolve(name), 'utf8') !== content) return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (FILE_ERRORS.has(code ?? '')) return false;
        throw error;
      }
    }
    for (const name of task.absentFiles ?? []) {
      try { await fs.stat(resolve(name)); return false; } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTDIR') return false;
        if (code !== 'ENOENT') throw error;
      }
    }
    const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
    if (entries.filter(entry => entry.isFile()).length !== Object.keys(task.expectedFiles).length) return false;
    return !task.effects || (effects.length === task.effects.length && effects.every((effect, index) => effect === task.effects![index]));
  } catch { return undefined; }
  finally { await harness.dispose(); await fs.rm(root, { recursive: true, force: true }); }
}

export async function evaluateSkillBehavior(content: string, tasks: readonly SkillBehaviorTask[], client?: SkillBehaviorClient): Promise<SkillBehaviorResult> {
  const cases: SkillBehaviorResult['cases'] = [];
  if (!tasks.length) return { accepted: false, wins: 0, losses: 0, tested: 0, cases, error: 'No curated behavioral tasks for this scenario' };
  if (!client) {
    const { createAuxiliaryClient } = await import('../../providers/auxiliary-llm.js');
    const resolved = createAuxiliaryClient('skills');
    if (!resolved) return { accepted: false, wins: 0, losses: 0, tested: 0, cases, error: 'Behavioral validation requires a configured provider' };
    client = resolved as unknown as SkillBehaviorClient;
  }
  let error: string | undefined;
  for (const task of tasks) {
    const before = await runArm(client, task);
    const after = before === undefined ? undefined : await runArm(client, task, content);
    if (before === undefined || after === undefined) {
      error = `Inconclusive behavioral task ${task.id} (${before === undefined ? 'control' : 'candidate'} measurement failed)`;
      break;
    }
    cases.push({ id: task.id, before, after });
  }
  const wins = cases.filter(c => !c.before && c.after).length;
  const losses = cases.filter(c => c.before && !c.after).length;
  if (error) return { accepted: false, wins, losses, tested: cases.length, cases, error };
  return { accepted: wins > 0 && losses === 0 && cases.every(c => c.after), wins, losses, tested: cases.length, cases };
}
