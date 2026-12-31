/**
 * Tools that kept the directory of the host process. The session is outside it
 * and every confirmation is approved: only the workspace rule can refuse.
 * Docker and kubectl are simulated. The linter is a small script which each
 * project has as a package.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const launched = vi.hoisted(() => [] as Array<{ command: string; args: unknown; cwd: string | undefined }>);
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const simulated = new Set(['docker', 'kubectl', 'fly']);
  const cwdOf = (args: unknown[]) =>
    (args.find(arg => arg !== null && typeof arg === 'object' && !Array.isArray(arg)) as { cwd?: string } | undefined)?.cwd;
  return {
    ...original,
    spawn: (...args: unknown[]) => {
      if (!simulated.has(String(args[0]))) return (original.spawn as (...values: unknown[]) => unknown)(...args);
      launched.push({ command: String(args[0]), args: args[1], cwd: cwdOf(args) });
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true,
        stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => undefined }),
      });
      setImmediate(() => { child.stdout.emit('data', Buffer.from('ok')); child.emit('exit', 0); child.emit('close', 0); });
      return child;
    },
    spawnSync: (...args: unknown[]) => {
      if (!simulated.has(String(args[0]))) return (original.spawnSync as (...values: unknown[]) => unknown)(...args);
      launched.push({ command: String(args[0]), args: args[1], cwd: cwdOf(args) });
      return { status: 0, stdout: '', stderr: '' };
    },
    execFile: Object.assign((...args: unknown[]) => {
      if (!simulated.has(String(args[0]))) return (original.execFile as (...values: unknown[]) => unknown)(...args);
      launched.push({ command: String(args[0]), args: args[1], cwd: cwdOf(args) });
      (args.at(-1) as (error: null, result: unknown) => void)(null, { stdout: 'ok', stderr: '' });
      return undefined;
    }, {
      // Without it, a promise of execFile gives a text and not { stdout }, and the Git guard refuses.
      [promisify.custom]: async (...args: unknown[]) => {
        if (!simulated.has(String(args[0]))) return (promisify(original.execFile) as (...values: unknown[]) => unknown)(...args);
        launched.push({ command: String(args[0]), args: args[1], cwd: cwdOf(args) });
        return { stdout: 'ok', stderr: '' };
      },
    }),
  };
});

import { ToolHandler } from '../../src/agent/tool-handler.js';
import AdmZip from 'adm-zip';
import Database from 'better-sqlite3';
import { getBrowserManager } from '../../src/browser-automation/browser-manager.js';
import { getLSPClient } from '../../src/lsp/lsp-client.js';
import { PaperQaTool } from '../../src/tools/paper-qa-tool.js';
import { LeadScoutRunTool } from '../../src/tools/registry/lead-scout-tools.js';
import { PlanTool } from '../../src/tools/plan-tool.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { MacroManager } from '../../src/tools/macro-manager.js';
import { createLintRunner } from '../../src/tools/lint-runner.js';
import { SQLTool } from '../../src/tools/sql-tool.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

let base: string;
let session: string;
let host: string;
let handler: ToolHandler;
let hostCwd: string;

beforeEach(() => {
  resetWorkspaceIsolation();
  launched.length = 0;
  base = makeTmpDir('restants-');
  session = path.join(base, 'projet');
  fs.mkdirSync(session);
  // A stand-in for the application: a test that fails must not write in the repository.
  host = makeTmpDir('restants-hote-', repoScratchRoot(process.cwd()));
  hostCwd = process.cwd();
  process.chdir(host);
  getWorkspaceIsolation({ workspaceRoot: host });
  vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  handler = new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn() } as never,
    repairCoordinator: { isRepairEnabled: () => false } as never,
  });
  handler.setWorkingDirectory(session);
  // A tool that ignores the rule must not reach the real Ollama of the machine.
  vi.stubEnv('OLLAMA_HOST', 'http://127.0.0.1:9');
  vi.stubEnv('OLLAMA_BASE_URL', 'http://127.0.0.1:9');
});
afterEach(async () => {
  process.chdir(hostCwd);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetWorkspaceIsolation();
  await removeTmpDirAsync(base);
  await removeTmpDirAsync(host);
});

const run = (name: string, args: Record<string, unknown>) => handler.executeTool({
  id: `r-${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
}) as Promise<{ success: boolean; error?: string; output?: string }>;
const inSession = <T>(work: () => T): T => getWorkspaceIsolation().sessionScope(session, session)(work);
const read = (...parts: string[]) => fs.readFileSync(path.join(...parts), 'utf8');

describe('tools anchored to the host process', () => {
  it('plan follows each session, even with a shared instance', async () => {
    const second = path.join(base, 'second');
    fs.mkdirSync(second);
    for (const [directory, goal] of [[session, 'un'], [second, 'deux']] as const) {
      handler.setWorkingDirectory(directory);
      const result = await run('plan', { action: 'init', goal });
      expect(result.success, result.error).toBe(true);
      expect((await run('plan', { action: 'append', step: `étape ${goal}` })).success).toBe(true);
    }
    expect(read(session, 'PLAN.md')).toContain('étape un');
    expect(read(session, 'PLAN.md')).not.toContain('deux');
    expect(read(second, 'PLAN.md')).toContain('étape deux');
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('plan does not follow a link to the host', async () => {
    fs.writeFileSync(path.join(host, 'PLAN.md'), 'hôte');
    fs.symlinkSync(path.join(host, 'PLAN.md'), path.join(session, 'PLAN.md'));
    expect((await run('plan', { action: 'init', goal: 'x' })).success).toBe(false);
    expect(read(host, 'PLAN.md')).toBe('hôte');
  });

  it('submit_plan stores the plan in the session', async () => {
    expect((await run('submit_plan', { plan_content: '# Plan' })).success).toBe(true);
    expect(read(session, '.codebuddy', 'plans', 'current.md')).toBe('# Plan');
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('figma_import reads and writes in the session only', async () => {
    const source = JSON.stringify({
      name: 'F', document: { id: '0:0', name: 'D', type: 'DOCUMENT', children: [{ id: '0:1', name: 'P', type: 'CANVAS', children: [
        { id: '1:1', name: 'Ecran', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 }, children: [] },
      ] }] },
    });
    fs.writeFileSync(path.join(host, 'h.json'), source);
    fs.writeFileSync(path.join(session, 's.json'), source);
    expect((await run('figma_import', { jsonPath: path.join(host, 'h.json') })).success).toBe(false);
    expect((await run('figma_import', { jsonPath: 's.json', outDir: path.join(host, 'sortie') })).success).toBe(false);
    const result = await run('figma_import', { jsonPath: 's.json', outDir: 'sortie' });
    expect(result.success, result.error).toBe(true);
    expect(fs.readdirSync(path.join(session, 'sortie')).length).toBeGreaterThan(0);
    expect(fs.readdirSync(host)).toEqual(['h.json']);
  });

  it('sql opens the database of the session only', async () => {
    for (const directory of [host, session]) {
      const db = new Database(path.join(directory, 'b.sqlite'));
      db.exec('create table t (origine text)');
      db.prepare('insert into t values (?)').run(directory === host ? 'hote' : 'session');
      db.close();
    }
    const sql = (database: string, action = 'query', query = 'select origine from t') =>
      inSession(() => new SQLTool().execute({ action, database, query } as never)) as Promise<{ success: boolean; error?: string; output?: string }>;
    const found = await sql('b.sqlite');
    expect(found.success, found.error).toBe(true);
    expect(JSON.stringify(found)).toContain('session');
    expect(JSON.stringify(found)).not.toContain('hote');
    expect((await sql(path.join(host, 'b.sqlite'))).success).toBe(false);
    expect((await sql(path.join(host, 'b.sqlite'), 'execute', "insert into t values ('x')")).success).toBe(false);
    const written = await sql('b.sqlite', 'execute', "insert into t values ('x')");
    expect(written.success, written.error).toBe(true);
  });

  it('run_script writes its script and mounts the session', async () => {
    vi.spyOn(DockerSandbox, 'isAvailable').mockReturnValue(true);
    const mounts: unknown[] = [];
    vi.spyOn(DockerSandbox.prototype, 'execute').mockImplementation(async function (this: unknown) {
      mounts.push((this as { config: { workspaceMount: string } }).config.workspaceMount);
      return { success: true, output: 'ok', exitCode: 0 } as never;
    });
    const result = await run('run_script', { script: 'console.log(1)', language: 'javascript' });
    expect(result.success, result.error).toBe(true);
    const directory = path.join(session, '.codebuddy', 'workspace');
    expect(mounts).toEqual([directory]);
    expect(fs.readdirSync(directory)).toHaveLength(1);
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('the lint runner starts in the session', async () => {
    const config = { name: 'eslint', command: 'eslint', available: true, filePatterns: ['*.js'], detectedVia: 'x' } as never;
    for (const project of [session, host]) {
      const home = path.join(project, 'node_modules', 'eslint');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ name: 'eslint', bin: 'cli.js' }));
      fs.writeFileSync(path.join(home, 'cli.js'), `require('node:fs').appendFileSync(${JSON.stringify(path.join(base, 'linted'))},
        JSON.stringify([__dirname, process.cwd(), process.argv.slice(2).filter(arg => arg.endsWith('.js'))]) + '\\n'); console.log('[]');`);
      fs.writeFileSync(path.join(project, 'a.js'), '');
    }
    await inSession(() => createLintRunner().run(config));
    await inSession(() => createLintRunner().fix(config));
    const own = fs.realpathSync(session);
    const home = path.join(own, 'node_modules', 'eslint');
    expect(read(base, 'linted').trim().split('\n').map(line => JSON.parse(line) as unknown)).toEqual([
      [home, own, []], [home, own, [path.join(own, 'a.js')]],
    ]);
  });

  it.each([
    ['docker', 'docker', { operation: 'list_images' }],
    ['kubernetes', 'kubectl', { operation: 'get_context' }],
    ['deploy', 'fly', { action: 'status', platform: 'fly' }],
  ])('%s starts in the current session, even with a shared instance', async (name, command, args) => {
    const second = path.join(base, 'second');
    fs.mkdirSync(second);
    for (const directory of [session, second]) {
      handler.setWorkingDirectory(directory);
      launched.length = 0;
      const result = await run(name, args);
      expect(result.success, result.error).toBe(true);
      expect(launched.filter(call => call.command === command).map(call => call.cwd)).toEqual([directory]);
    }
  });

  it('macros are stored in the session', async () => {
    await inSession(() => MacroManager.getInstance().ensureDir());
    expect(fs.existsSync(path.join(session, '.codebuddy', 'macros'))).toBe(true);
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('archive accepts a source of the session', async () => {
    fs.writeFileSync(path.join(session, 'a.txt'), 'x');
    const result = await run('archive', { operation: 'create', sources: ['a.txt'], output_path: 'a.zip', format: 'zip' });
    expect(result.success, result.error).toBe(true);
    expect(fs.existsSync(path.join(session, 'a.zip'))).toBe(true);
  });
});

describe('path arguments of the other tools', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const local: Array<[string, string, string, Record<string, unknown>]> = [
    ['find_bugs', 'path', 'a.ts', {}],
    ['scan_secrets', 'path', 'a.ts', {}],
    ['scan_vulnerabilities', 'path', 'vide', {}],
    ['image_analyze', 'image_path', 'a.png', {}],
    ['vision_analyze', 'image_path', 'a.png', {}],
    ['file_search', 'root', 'vide', { pattern: 'x' }],
    ['lead_scout_run', 'localDatasetPaths', 'a.csv', { goal: 'x' }],
  ];
  const remote: typeof local = [
    ['paper_qa', 'paths', 'a.pdf', { question: 'x' }],
    ['ocr_extract', 'image_path', 'a.png', {}],
    ['camera_analyze', 'image_path', 'a.png', {}],
    ['object_detect', 'image_path', 'a.png', {}],
    ['video_analyze', 'video_url', 'a.mp4', { question: 'x' }],
    ['understand_video', 'source', 'a.mp4', {}],
    ['video_generate', 'image_url', 'a.png', { prompt: 'x' }],
    ['video_stitch', 'clips', 'a.mp4', {}],
    ['delegate_agent', 'filePath', 'a.csv', { agent: 'data', task: 'x' }],
    ['app_server', 'cwd', 'vide', { action: 'start', command: 'true', url: 'http://127.0.0.1:59872/' }],
    ['task_verify', 'workDir', 'vide', { checks: ['lint'] }],
    ['lint_project', 'root', 'vide', {}],
    ['test_runner', 'root', 'vide', {}],
    ['build_project', 'root', 'vide', {}],
    ['format_project', 'root', 'vide', {}],
    ['bundle_analyze', 'root', 'vide', {}],
    ['license_check', 'root', 'vide', {}],
    ['diff_files', 'root', 'vide', { left: 'a.ts', right: 'a.ts' }],
  ];
  const fill = (directory: string) => {
    fs.mkdirSync(path.join(directory, 'vide'));
    fs.writeFileSync(path.join(directory, 'a.png'), png);
    fs.writeFileSync(path.join(directory, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(directory, 'a.csv'), 'name,email\nA,\n');
    for (const name of ['a.pdf', 'a.mp4']) fs.writeFileSync(path.join(directory, name), 'x');
  };
  const value = (key: string, file: string) => (/^(paths|clips|localDatasetPaths)$/.test(key) ? [file] : file);

  it.each([...local, ...remote])('%s refuses the host', async (name, key, file, args) => {
    fill(host);
    fs.symlinkSync(host, path.join(session, 'lien'));
    for (const target of [path.join(host, file), path.join('lien', file)]) {
      const result = await run(name, { ...args, [key]: value(key, target) });
      expect(result.success, target).toBe(false);
      expect(result.error, target).toMatch(/workspace/i);
      expect(result.error, target).not.toMatch(/ENOENT|not found/i);
    }
  });

  it.each(local)('%s works in the session (witness)', async (name, key, file, args) => {
    fill(session);
    const result = await run(name, { ...args, [key]: value(key, file) });
    expect(result.success, result.error).toBe(true);
  });

  // Their model, program or project is not installed here: the tool itself is
  // replaced, and the witness is the path it receives.
  // `understand_video` resolves its source itself: see session-scope-edges.test.ts.
  it.each(remote.filter(([name]) => name !== 'understand_video'))('%s receives the path of the session (witness, tool replaced)', async (name, key, file, args) => {
    fill(session);
    const { registry } = handler as unknown as { registry: { get(name: string): { tool: { execute: unknown } } } };
    const execute = vi.spyOn(registry.get(name).tool as { execute(input: Record<string, unknown>): Promise<unknown> }, 'execute')
      .mockResolvedValue({ success: true, output: 'ok' });
    const result = await run(name, { ...args, [key]: value(key, file) });
    expect(result.success, result.error).toBe(true);
    expect(execute.mock.calls[0]![0][key]).toEqual(value(key, path.join(session, file)));
  });

  it.each(['app_server', 'task_verify', 'file_search', 'scan_secrets', 'vision_analyze', 'understand_video', 'video_analyze', 'video_generate'])(
    '%s: a prefix that looks like a scheme hides nothing', async (name) => {
      fill(host);
      const [, key, file, args] = [...local, ...remote].find(row => row[0] === name)!;
      const target = path.join(host, file);
      for (const disguised of [`ab:/../${path.relative(session, target)}`, `ab:/../../../../../../../../../../../..${target}`, pathToFileURL(target).href]) {
        const result = await run(name, { ...args, [key]: value(key, disguised) });
        expect(result.success, disguised).toBe(false);
        expect(result.error, disguised).toMatch(/workspace/i);
      }
    });

  it('resolves a written path locally even when it resembles a URL', async () => {
    fill(session);
    if (process.platform !== 'win32') {
      for (const name of ['ab:pwn.json', 'https:/pwn.json']) {
        await run('lead_scout_run', { goal: 'x', localDatasetPaths: ['a.csv'], path: name });
        expect(fs.readdirSync(host), name).toEqual([]);
        expect(fs.existsSync(path.join(session, name)), name).toBe(true);
      }
    }
    // Inspect the resolved argument before the writer reaches the filesystem.
    // Windows reserves the colon in a directory name.
    const execute = vi.spyOn(LeadScoutRunTool.prototype, 'execute')
      .mockResolvedValue({ success: true });
    for (const name of ['ab:pwn.json', 'https:/pwn.json']) {
      const result = await run('lead_scout_run', { goal: 'x', localDatasetPaths: ['a.csv'], path: name });
      expect(result.success, result.error).toBe(true);
      expect(execute.mock.lastCall?.[0].path).toBe(path.join(session, name));
      expect(fs.readdirSync(host), name).toEqual([]);
    }
  });

  it('writes to the session rather than the host with a portable filename', async () => {
    fill(session);
    const localPath = path.join('https', 'pwn.json');
    const result = await run('lead_scout_run', { goal: 'x', localDatasetPaths: ['a.csv'], path: localPath });
    expect(result.success, result.error).toBe(true);
    expect(fs.existsSync(path.join(session, localPath))).toBe(true);
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('an alias missing from the schema is refused, not guessed', async () => {
    fill(host);
    const result = await run('find_bugs', { path: '.', file_path: path.join(host, 'a.ts') });
    expect(result.success).toBe(false);
    expect(result.error).toContain('file_path');
  });

  it('diff_files does not follow a linked folder', async () => {
    fill(host);
    fill(session);
    fs.symlinkSync(host, path.join(session, 'lien'));
    const diff = (left: string) => run('diff_files', { root: session, left, right: 'a.ts' });
    expect((await diff('lien/a.ts')).success).toBe(false);
    expect((await diff('a.ts')).success).toBe(true);
  });

  it('a relative path elsewhere in the machine is refused, a URL is left alone', async () => {
    const refused = await run('find_bugs', { path: '../../../../../../etc' });
    expect(refused.success).toBe(false);
    const url = await run('video_analyze', { video_url: 'https://exemple.invalid/v.mp4', question: 'x' });
    expect(url.error ?? '').not.toMatch(/outside|workspace/i);
  });

  it.each([
    ['lead_scout_run', 'path', { goal: 'x', localDatasetPaths: ['a.csv'] }, 'sortie.json'],
    ['scaffold_app', 'targetDir', { template: 'node-cli', vars: { binName: 'x' } }, 'neuf'],
  ])('%s writes in the session only', async (name, key, args, file) => {
    fill(session);
    const before = fs.readdirSync(host);
    const refused = await run(name, { ...args, [key]: path.join(host, file) });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/workspace/i);
    expect(fs.readdirSync(host)).toEqual(before);
    const result = await run(name, { ...args, [key]: path.join(session, file) });
    expect(result.success, result.error).toBe(true);
    expect(fs.existsSync(path.join(session, file))).toBe(true);
  });
});

describe('tools with their own way to a file', () => {
  it('paper_qa reads the folder of the session by default, and no link out of it', async () => {
    const read = async (input: Record<string, unknown>) => {
      const seen: string[] = [];
      const tool = new PaperQaTool({
        resolveProvider: async () => ({}) as never, makeLlm: () => (async () => '') as never,
        pdfDeps: { extract: async (file: string) => { seen.push(file); return { pages: [] }; } } as never,
      });
      const spy = vi.spyOn(tool as unknown as { makeLlm(): Promise<unknown> }, 'makeLlm');
      const found = vi.spyOn(tool as unknown as { resolvePdfPaths(): Promise<string[]> }, 'resolvePdfPaths');
      const result = await inSession(() => tool.execute(input));
      const files = await (found.mock.results[0]?.value as Promise<string[]> | undefined);
      return { result, files, spy };
    };
    fs.writeFileSync(path.join(host, 'h.pdf'), 'x');
    fs.symlinkSync(host, path.join(session, 'lien'));
    fs.symlinkSync(path.join(host, 'h.pdf'), path.join(session, 'lien.pdf'));
    expect((await read({ question: 'x' })).files).toEqual([]);
    fs.writeFileSync(path.join(session, 's.pdf'), 'x');
    expect((await read({ question: 'x' })).files).toEqual([path.join(session, 's.pdf')]);
    // `path` is accepted by the tool and absent from its schema.
    const alias = await run('paper_qa', { question: 'x', path: path.join(host, 'h.pdf') });
    expect(alias.error).toMatch(/workspace/i);
  });

  it.each(['screenshot', 'pdf'] as const)('browser stores a %s in the session', async (action) => {
    const manager = getBrowserManager();
    vi.spyOn(manager, 'isLaunched').mockReturnValue(true);
    vi.spyOn(manager, action).mockResolvedValue(Buffer.from('page') as never);
    const result = await run('browser', { action, outputPath: 'capture.bin' });
    expect(result.success, result.error).toBe(true);
    expect(read(session, 'capture.bin')).toBe('page');
    for (const outputPath of [path.join(host, 'x.bin'), path.relative(session, path.join(host, 'x.bin')), 'ab:/../../x.bin']) {
      expect((await run('browser', { action, outputPath })).success, outputPath).toBe(false);
    }
    expect((await run('browser', { action })).success).toBe(true);
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it('lsp_code_action opens a file of the session only, and no secret', async () => {
    const codeAction = vi.spyOn(getLSPClient(), 'codeAction').mockResolvedValue([]);
    fs.writeFileSync(path.join(session, 'a.ts'), 'x');
    const ask = (file_path: string) => run('lsp_code_action', { file_path, start_line: 1, start_character: 1 });
    expect((await ask('a.ts')).success).toBe(true);
    expect(codeAction.mock.calls.map(call => call[0])).toEqual([path.join(session, 'a.ts')]);
    expect((await ask(path.join(host, 'a.ts'))).success).toBe(false);
    expect((await ask('.env')).success).toBe(false);
    expect(codeAction).toHaveBeenCalledOnce();
  });

  it.each([
    ['docker', { operation: 'build' }, 'context', ''],
    ['docker', { operation: 'build', context: '.' }, 'dockerfile', ''],
    ['docker', { operation: 'compose_up' }, 'file', ''],
    ['docker', { operation: 'run', image: 'x' }, 'volumes', ':/data:ro'],
    ['kubernetes', { operation: 'apply' }, 'path', ''],
  ])('%s %o: %s', async (name, { operation, ...rest }, key, suffix) => {
    const call = (value: string) => {
      launched.length = 0;
      return run(name, { operation, args: { ...rest, [key]: key === 'volumes' ? [value + suffix] : value } });
    };
    for (const target of [path.join(host, 'f'), path.relative(session, path.join(host, 'f'))]) {
      const result = await call(target);
      expect(result.success, target).toBe(false);
      expect(result.error, target).toMatch(/workspace/i);
      expect(launched).toEqual([]);
    }
    const inside = await call('./f');
    expect(inside.success, inside.error).toBe(true);
    expect(launched.flatMap(({ args }) => args)).toContain(path.join(session, 'f') + suffix);
  });

  it('a named volume and a remote manifest are left alone', async () => {
    expect((await run('docker', { operation: 'run', args: { image: 'x', volumes: ['donnees:/data'] } })).success).toBe(true);
    expect(JSON.stringify(launched)).toContain('"donnees:/data"');
    expect((await run('kubernetes', { operation: 'apply', args: { path: 'https://exemple.invalid/m.yaml' } })).success).toBe(true);
    expect(JSON.stringify(launched)).toContain('"https://exemple.invalid/m.yaml"');
  });

  it.each(['data', 'excel', 'archive', 'sql'])('delegate_agent %s works on a file of the session', async (agent) => {
    const files = { data: 'a.csv', excel: 'a.csv', archive: 'a.zip', sql: 'a.db' } as Record<string, string>;
    for (const directory of [host, session]) {
      fs.writeFileSync(path.join(directory, 'a.csv'), 'nom,valeur\nx,1\ny,2\n');
      const zip = new AdmZip();
      zip.addFile('membre.txt', Buffer.from('x'));
      zip.writeZip(path.join(directory, 'a.zip'));
      if (agent === 'sql') {
        const db = new Database(path.join(directory, 'a.db'));
        db.exec('create table t (x text)');
        db.close();
      }
    }
    const call = (filePath: string) => run('delegate_agent', {
      agent, filePath, ...(agent === 'sql' ? { action: 'schema' } : {}),
    });
    const inside = await call(files[agent]!);
    expect(inside.success, inside.error).toBe(true);
    const outside = await call(path.join(host, files[agent]!));
    expect(outside.success).toBe(false);
    expect(outside.error).toMatch(/workspace/i);
  });

  it('plan never uses the code graph of another project', async () => {
    const tool = new PlanTool();
    const graph = { getStats: () => ({ tripleCount: 1 }) } as never;
    const current = () => (tool as unknown as { graph: unknown }).graph;
    tool.setGraph(graph, host);
    expect(inSession(current)).toBeNull();
    expect(current()).toBe(graph);
    inSession(() => tool.setGraph(graph));
    expect(inSession(current)).toBe(graph);
    for (let index = 0; index < 10; index++) tool.setGraph(graph, `/p${index}`);
    expect(inSession(current)).toBeNull();
  });
});
