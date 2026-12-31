/**
 * Cases where the session was forgotten on the way to a tool. The host and the
 * session are both below `tmp/` of the repository: the system temporary folder
 * is readable by every session, so a refusal there would prove nothing.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getBrowserTool } from '../../src/browser-automation/browser-tool.js';
import { getBrowserManager } from '../../src/browser-automation/browser-manager.js';
import { getCronScheduler, resetCronScheduler, type CronScheduler } from '../../src/scheduler/cron-scheduler.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';
import { executeCronjobTool } from '../../src/tools/cronjob-tool.js';
import { PlanTool } from '../../src/tools/plan-tool.js';
import { understandVideoCloud } from '../../src/tools/video/cloud-understand.js';
import { resolveVideoSource } from '../../src/tools/video/video-source.js';
import { understandVideo } from '../../src/tools/video/video-understanding.js';
import { detectObjectsInImage } from '../../src/tools/vision/object-detection.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation, scopedSessionDirectory } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

type Result = { success: boolean; error?: string; output?: string };
let base: string;
let host: string;
let session: string;
let before: string;

beforeEach(() => {
  resetWorkspaceIsolation();
  before = process.cwd();
  base = fs.realpathSync(makeTmpDir('bords-', repoScratchRoot(before)));
  host = path.join(base, 'hote');
  session = path.join(base, 'session');
  for (const dir of [host, session]) {
    fs.mkdirSync(path.join(dir, 'sous'), { recursive: true });
    fs.writeFileSync(path.join(dir, `${path.basename(dir)}.md`), 'x');
  }
  process.chdir(host);
  getWorkspaceIsolation({ workspaceRoot: host });
  vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
});
afterEach(async () => {
  process.chdir(before);
  vi.restoreAllMocks();
  resetWorkspaceIsolation();
  await removeTmpDirAsync(base);
});

const newHandler = () => new ToolHandler({
  checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
  hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
  marketplace: { executeTool: vi.fn() } as never,
  repairCoordinator: { isRepairEnabled: () => false } as never,
});
const run = (handler: ToolHandler, name: string, args: Record<string, unknown>) => handler.executeTool({
  id: `b-${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
}) as Promise<Result>;
const inSession = <T>(work: () => T): T => getWorkspaceIsolation().sessionScope(session, session)(work);
const movedHost = <T>(work: () => T): T => getWorkspaceIsolation().sessionScope(host, path.join(host, 'sous'))(work);

describe('a handler or a registry call that does not name its directory', () => {
  it('stays confined in the session that started it', async () => {
    const handler = newHandler();
    await inSession(async () => {
      const list = await run(handler, 'list_directory', {});
      expect(list.output).toContain('session.md');
      expect(list.output).not.toContain('hote.md');
      expect((await run(handler, 'view_file', { path: path.join(host, 'hote.md') })).success).toBe(false);
      expect((await run(handler, 'create_file', { path: 'neuf.txt', content: 'x' })).success).toBe(true);
      const shell = await run(handler, 'bash', { command: 'pwd' });
      expect(shell.output).toContain(session);
      const stream = handler.executeToolStreaming({ id: 'flux', type: 'function', function: { name: 'bash', arguments: '{"command":"pwd"}' } });
      let step = await stream.next();
      while (!step.done) step = await stream.next();
      expect(step.value.output).toContain(session);
    });
    expect(fs.existsSync(path.join(session, 'neuf.txt'))).toBe(true);
    expect(fs.existsSync(path.join(host, 'neuf.txt'))).toBe(false);
    await inSession(async () => {
      const moved = await run(handler, 'bash', { command: 'cd sous' });
      expect(moved.success).toBe(false);
      expect(moved.error).toContain('cd sous &&');
      // The same answer whether the target exists or not: nothing is looked up.
      for (const target of [host, path.join(host, 'absent'), path.join(host, 'hote.md')]) {
        const refused = await run(handler, 'bash', { command: `cd ${target}` });
        expect(refused.success).toBe(false);
        expect(refused.error, target).toContain('directory of its caller');
      }
      expect((await run(handler, 'list_directory', {})).output).toContain('session.md');
    });
    // Outside any session, the same handler works for the host (witness).
    expect((await run(handler, 'list_directory', {})).output).toContain('hote.md');
  });

  it('gives the tool the directory of the session as its context', async () => {
    newHandler();
    const seen: unknown[] = [];
    getFormalToolRegistry().register({
      name: 'sonde_contexte', description: 'sonde', isAvailable: () => true,
      getSchema: () => ({ name: 'sonde_contexte', description: 'sonde', parameters: { type: 'object', properties: {} } }),
      getMetadata: () => ({ name: 'sonde_contexte', description: 'sonde', category: 'utility', keywords: [], priority: 1 }),
      execute: async (_input: unknown, context?: { cwd?: string }) => { seen.push(context?.cwd); return { success: true }; },
    } as never, { override: true } as never);
    try {
      await inSession(() => getFormalToolRegistry().execute('sonde_contexte', {}));
      await getFormalToolRegistry().execute('sonde_contexte', {});
      expect(seen).toEqual([session, undefined]);
    } finally { getFormalToolRegistry().unregister('sonde_contexte'); }
  });
});

describe('cronjob', () => {
  let scheduler: CronScheduler;
  const seen: Array<string | undefined> = [];
  beforeEach(async () => {
    seen.length = 0;
    await resetCronScheduler();
    scheduler = getCronScheduler({ persistPath: path.join(base, 'jobs.json'), historyPath: path.join(base, 'runs') });
    scheduler.setTaskExecutor(async () => { seen.push(scopedSessionDirectory()); return { success: true, output: 'ok' }; });
  });
  afterEach(async () => { await resetCronScheduler(); });
  const create = (extra: Record<string, unknown>) =>
    executeCronjobTool({ action: 'create', name: 'x', every: '3600000', ...extra }) as Promise<Result & { data?: { job: { id: string; task: unknown; preCheck?: unknown } } }>;

  it('is refused as a whole in a session limited to its project: the jobs belong to the machine', async () => {
    const other = await create({ message: 'tâche d un autre projet' });
    expect(other.success, other.error).toBe(true);
    const id = other.data!.job.id;
    const jobs = JSON.stringify(scheduler.listJobs());
    const asks: Array<[string, Record<string, unknown>]> = [
      ['add', { action: 'create', name: 'y', every: '3600000', message: 'x' }],
      ['add', { action: 'create', name: 'y', every: '3600000', skill: 'x' }],
      ['add', { action: 'create', name: 'y', every: '3600000', command: { executable: 'node', cwd: session } }],
      ...['pause', 'resume', 'remove', 'run', 'show'].map((action): [string, Record<string, unknown>] => [action, { action, id }]),
      ['list', { action: 'list' }],
    ];
    const handler = newHandler();
    handler.setWorkingDirectory(session);
    for (const [command, input] of asks) {
      for (const result of [await inSession(() => executeCronjobTool(input)) as Result, await run(handler, 'cronjob', input)]) {
        expect(result.success, JSON.stringify(input)).toBe(false);
        expect(result.error).toContain(`buddy cron ${command}`);
        // Not even the name of the jobs of other projects.
        expect(JSON.stringify(result)).not.toContain('autre projet');
      }
    }
    expect(JSON.stringify(scheduler.listJobs())).toBe(jobs);
    expect(seen).toEqual([]);
  });

  it('keeps every action for the project of the host, moved by cd or not (witness)', async () => {
    for (const enter of [<T>(work: () => T) => work(), movedHost]) {
      const call = (input: Record<string, unknown>) => enter(() => executeCronjobTool(input)) as Promise<Result & { data?: { job: { id: string } } }>;
      const created = await call({ action: 'create', name: 'y', every: '3600000', message: 'x' });
      expect(created.success, created.error).toBe(true);
      for (const action of ['show', 'pause', 'resume', 'run', 'remove']) {
        const result = await call({ action, id: created.data!.job.id });
        expect(result.success, `${action}: ${result.error}`).toBe(true);
      }
      expect((await call({ action: 'list' })).success).toBe(true);
    }
    // The job never receives the directory of the caller.
    expect(seen).toEqual([undefined, undefined]);
  });

  it('is refused after an approved cd to another project, says why, and comes back with it', async () => {
    const handler = newHandler();
    const list = () => run(handler, 'cronjob', { action: 'list' });
    expect((await list()).success).toBe(true);
    expect((await run(handler, 'bash', { command: `cd ${session}` })).success).toBe(true);
    const refused = await list();
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('directory Code Buddy was started from');
    expect(refused.error).toContain('buddy cron list');
    expect((await run(handler, 'bash', { command: `cd ${host}` })).success).toBe(true);
    expect((await list()).success).toBe(true);
  });

  it.each(['', '   ', undefined])('a blank directory (%j) is the current one', async (blank) => {
    const here = path.join(host, 'sous');
    const command = { executable: 'node', args: ['-v'], cwd: blank };
    for (const given of [command, JSON.stringify(command)]) {
      const script = await movedHost(() => create({ command: given }));
      expect(script.data?.job.task).toMatchObject({ command: { cwd: here } });
    }
    const watchdog = await movedHost(() => create({
      watchdog: { checks: [{ type: 'repo', repoDir: blank }, { type: 'disk', path: blank }, { type: 'build', command }] },
      preCheck: { type: 'command', command },
    }));
    expect(watchdog.success, watchdog.error).toBe(true);
    expect(watchdog.data!.job.task).toMatchObject({ watchdog: { checks: [{ repoDir: here }, { path: here }, { command: { cwd: here } }] } });
    expect(watchdog.data!.job.preCheck).toMatchObject({ command: { cwd: here } });
  });

  it.each(['command', 'watchdog', 'preCheck'])('%s: JSON text is read once, and never names a file', async (key) => {
    const spec = { executable: 'node', type: 'command', checks: [{ type: 'disk' }], command: { executable: 'node' } };
    const file = path.join(host, 'spec.json');
    fs.writeFileSync(file, JSON.stringify(spec));
    const readFile = vi.spyOn(fs, 'readFileSync');
    const task = key === 'preCheck' ? { message: 'x' } : {};
    for (const enter of [<T>(work: () => T) => work(), movedHost]) {
      const ask = (value: unknown) => enter(() => create({ ...task, [key]: value }));
      expect((await ask(JSON.stringify(spec))).success).toBe(true);
      for (const value of [`@${file}`, JSON.stringify(`@${file}`), JSON.stringify(JSON.stringify(spec))]) {
        expect((await ask(value)).success, value).toBe(false);
      }
    }
    expect(readFile.mock.calls.map(call => String(call[0]))).not.toContain(file);
    expect(scheduler.listJobs()).toHaveLength(2);
  });

  it.each(['command', 'watchdog', 'preCheck', 'continuity'])('%s: the file shortcut of the CLI is not offered to the model', async (key) => {
    const file = path.join(host, 'spec.json');
    fs.writeFileSync(file, JSON.stringify({ executable: 'node', type: 'command', checks: [{ type: 'disk' }], command: { executable: 'node' }, enabled: true }));
    const result = await create({ ...(key === 'command' || key === 'watchdog' ? {} : { message: 'x' }), [key]: `@${file}` });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(new RegExp(`${key}.*JSON`));
    expect(scheduler.listJobs()).toEqual([]);
  });
});

it('the shell judges a relative name in the directory of the session, not in the one of the process', async () => {
  fs.writeFileSync(path.join(session, '.env'), 'CLE=factice');
  fs.writeFileSync(path.join(session, 'vrai.json'), '{"lisible":true}');
  fs.symlinkSync(path.join(session, '.env'), path.join(session, 'lien.json'));
  fs.symlinkSync(path.join(session, '.env'), path.join(session, 'sous', 'lien.json'));
  const handler = newHandler();
  handler.setWorkingDirectory(session);
  const stream = async (command: string) => {
    const iterator = handler.executeToolStreaming({ id: 'flux', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } });
    let step = await iterator.next();
    while (!step.done) step = await iterator.next();
    return step.value as Result;
  };
  for (const ask of [(command: string) => run(handler, 'bash', { command }), stream]) {
    for (const command of ['cat lien.json', 'cd sous && cat lien.json']) {
      const refused = await ask(command);
      expect(refused.success, command).toBe(false);
      expect(refused.error, command).toMatch(/credential/i);
      expect(JSON.stringify(refused), command).not.toContain('factice');
    }
    const shown = await ask('cat vrai.json');
    expect(shown.success, shown.error).toBe(true);
    expect(shown.output).toContain('lisible');
  }
});

it('object_detect writes a bare file name in the session', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  for (const dir of [session, path.join(host, 'sous')]) fs.writeFileSync(path.join(dir, 'a.png'), png);
  const targets: unknown[] = [];
  const handler = newHandler();
  const { registry } = handler as unknown as { registry: { get(name: string): { tool: { execute: unknown } } } };
  vi.spyOn(registry.get('object_detect').tool as { execute(input: Record<string, unknown>, context: { cwd: string }): Promise<unknown> }, 'execute')
    .mockImplementation(async (input, context) => {
      const result = await detectObjectsInImage({
        imagePath: String(input.image_path), saveAnnotated: true, annotatedOutputPath: String(input.annotated_output_path), modelPath: 'yolo.pt',
      } as never, { rootDir: context.cwd }, {
        runYolo: async (request: { annotatedImagePath?: string }) => { targets.push(request.annotatedImagePath); return { detections: [] }; },
      } as never);
      return { success: true, output: JSON.stringify(result) };
    });
  const detect = (annotated_output_path: string) => run(handler, 'object_detect', { image_path: 'a.png', save_annotated: true, annotated_output_path });
  handler.setWorkingDirectory(session);
  const inside = await detect('sortie.png');
  expect(inside.success, inside.error).toBe(true);
  expect((await detect(path.join(host, 'sortie.png'))).success).toBe(false);
  handler.restoreWorkingDirectory(path.join(host, 'sous'), host);
  const moved = await detect('sortie.png');
  expect(moved.success, moved.error).toBe(true);
  expect(targets).toEqual([path.join(session, 'sortie.png'), path.join(host, 'sous', 'sortie.png')]);
});

it.each(['firecrawl_scrape', 'web_fetch'])('%s: a file URL is a path of the session', async (name) => {
  const { resolveSessionPathArguments } = await import('../../src/tools/registry/session-path-arguments.js');
  const ask = (url: string) => inSession(() => resolveSessionPathArguments(name, { url }, ['url']));
  expect(() => ask(pathToFileURL(path.join(host, 'hote.md')).href)).toThrow(/workspace/i);
  expect(ask('https://exemple.invalid/')).toEqual({ url: 'https://exemple.invalid/' });
});

it('workspace_read keeps a path relative to the other repository', async () => {
  const { resolveSessionPathArguments } = await import('../../src/tools/registry/session-path-arguments.js');
  fs.symlinkSync(host, path.join(session, 'docs'));
  const input = { repo: 'autre', path: 'docs/a.md' };
  expect(inSession(() => resolveSessionPathArguments('workspace_read', input, ['repo', 'path']))).toEqual(input);
});

describe('understand_video', () => {
  const watch = (source: string) => {
    const asked: string[] = [];
    return inSession(async () => {
      const { registry } = newHandler() as unknown as { registry: { get(name: string): { tool: { execute: unknown } }; execute(name: string, input: unknown, context: unknown): Promise<Result> } };
      vi.spyOn(registry.get('understand_video').tool as { execute(input: { source: string }, context: { cwd: string }): Promise<unknown> }, 'execute')
        .mockImplementation(async (input, context) => {
          const result = await understandVideo({ source: input.source }, {
            cwd: context.cwd, outDir: path.join(session, 'v'), ckgBridge: null as never,
            fetchCaptions: async (url: string) => { asked.push(url); return null; },
            downloadAudio: async (url: string) => { asked.push(url); return { wavPath: 'x.wav' } as never; },
            extractAudio: async (file: string) => { asked.push(file); return { success: true, data: { path: 'x.wav' } }; },
            transcribeLong: async () => [{ start: 0, end: 1, text: 'bonjour' }] as never,
          } as never);
          return 'error' in result ? { success: false, error: result.error } : { success: true, output: 'ok' };
        });
      const result = await registry.execute('understand_video', { source }, { cwd: session });
      return { result, asked };
    });
  };

  it.each([
    'youtu.be/dQw4w9WgXcQ', 'www.youtube.com/watch?v=dQw4w9WgXcQ',
    'Regarde cette vidéo https://youtu.be/dQw4w9WgXcQ', 'Avant /../ puis https://youtu.be/dQw4w9WgXcQ merci',
  ])('finds the link in %j', async (source) => {
    const { result, asked } = await watch(source);
    expect(result.success, result.error).toBe(true);
    expect(new Set(asked)).toEqual(new Set(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']));
  });

  it.each(['www.youtube.com/live/dQw4w9WgXcQ', 'Regarde (https://www.youtube.com/live/dQw4w9WgXcQ).',
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ !', 'm.youtube.com/shorts/dQw4w9WgXcQ?feature=share'])('also finds %j', async (source) => {
    expect(new Set((await watch(source)).asked)).toEqual(new Set(['https://www.youtube.com/watch?v=dQw4w9WgXcQ']));
  });

  it.each(['notyoutube.com/watch?v=dQw4w9WgXcQ', 'evil-youtu.be/dQw4w9WgXcQ', 'Regarde https://exemple.invalid/youtu.be/dQw4w9WgXcQ',
    'Regarde https://exemple.invalid/a?ref=youtube.com&v=dQw4w9WgXcQ', 'Regarde https://youtube.com@exemple.invalid/watch?v=dQw4w9WgXcQ',
    'youtube.com.exemple.invalid/watch?v=dQw4w9WgXcQ'])('is not fooled by %j', async (source) => {
    const { result, asked } = await watch(source);
    expect(result.success).toBe(false);
    expect(asked).toEqual([]);
  });

  it('a local file keeps its path, even when a folder is named like the site', async () => {
    for (const file of ['videos/youtu.be/dQw4w9WgXcQ.mp4', 'youtube.com/shorts/dQw4w9WgXcQ', './youtu.be/dQw4w9WgXcQ']) {
      const full = path.join(session, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'x');
      for (const source of [file, full, pathToFileURL(full).href]) {
        const { result, asked } = await watch(source);
        expect(result.success, result.error).toBe(true);
        expect(asked, source).toEqual([full]);
      }
    }
  });

  it('a clean address is passed as it is', async () => {
    const source = 'https://youtu.be/dQw4w9WgXcQ?t=42';
    expect(new Set((await watch(source)).asked)).toEqual(new Set([source]));
  });

  it('a file is taken in the session, never in the host', async () => {
    for (const dir of [host, session]) fs.writeFileSync(path.join(dir, 'a.mp4'), 'x');
    for (const source of ['a.mp4', pathToFileURL(path.join(session, 'a.mp4')).href]) {
      const inside = await watch(source);
      expect(inside.result.success, inside.result.error).toBe(true);
      expect(inside.asked).toEqual([path.join(session, 'a.mp4')]);
    }
    for (const source of [path.join(host, 'a.mp4'), '../hote/a.mp4', pathToFileURL(path.join(host, 'a.mp4')).href, 'ab:/../../hote/a.mp4']) {
      const outside = await watch(source);
      expect(outside.result.success, source).toBe(false);
      expect(outside.result.error, source).toMatch(/workspace/i);
      expect(outside.asked, source).toEqual([]);
    }
  });
});

describe('understand_video decides once what its source is', () => {
  const inHost = <T>(work: () => T): T => work();
  const enters = [['host', inHost, () => host], ['limited session', inSession, () => session]] as const;
  /** Every leg at once: words, pictures, cloud. The network and ffmpeg are simulated. */
  const study = async (enter: typeof inHost, source: string) => {
    const remote: string[] = [];
    const local: string[] = [];
    const sent: Array<{ kind: string; uri?: string; bytes?: string }> = [];
    const result = await enter(() => understandVideo({ source, visual: true, cloud: true }, {
      outDir: path.join(base, 'v'), ckgBridge: null as never,
      fetchCaptions: async (url: string) => { remote.push(url); return null; },
      downloadAudio: async (url: string) => { remote.push(url); return { wavPath: 'x.wav' } as never; },
      downloadVideo: async (url: string) => { remote.push(url); return { error: 'refusé' } as never; },
      sampleYoutubeStoryboard: async (url: string) => { remote.push(url); return { error: 'refusé' } as never; },
      extractAudio: async (file: string) => { local.push(file); return { success: true, data: { path: 'x.wav' } }; },
      sampleFrames: async (file: string) => { local.push(file); return []; },
      transcribeLong: async () => [{ t_start: 0, t_end: 1, said: 'bonjour' }],
      cloudDeps: {
        env: { GEMINI_API_KEY: 'factice' },
        callGemini: async ({ sourceKind, parts }) => {
          const data = parts[0]?.inlineData?.data;
          sent.push({ kind: sourceKind, uri: parts[0]?.fileData?.fileUri, bytes: data && Buffer.from(data, 'base64').toString() });
          return 'réponse';
        },
      },
    }));
    return { result, remote, local, sent };
  };
  const LINK = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

  it.each(enters)('a local file named like the site stays local on every leg (%s)', async (_name, enter, here) => {
    for (const file of ['youtube.com/shorts/dQw4w9WgXcQ', 'youtu.be/dQw4w9WgXcQ', 'archive youtu.be/dQw4w9WgXcQ',
      'clip youtube.com/shorts/dQw4w9WgXcQ', 'youtu.be/2026-01-01a/clip.mp4']) {
      const full = path.join(here(), file);
      fs.rmSync(path.join(here(), 'youtu.be'), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'film');
      for (const source of [file, `./${file}`, full, pathToFileURL(full).href]) {
        const seen = await study(enter, source);
        expect(seen.remote, source).toEqual([]);
        expect(seen.local, source).toEqual([full, full]);
        expect(seen.sent, source).toEqual([{ kind: 'file-inline', uri: undefined, bytes: 'film' }]);
        expect(seen.result, source).toMatchObject({ method: 'local-file', source: full });
        // The transcript of a file must not take the name of the one of a YouTube video.
        expect(path.basename((seen.result as { transcriptPath: string }).transcriptPath), source).not.toContain('yt-');
      }
    }
  });

  it.each(enters)('a link stays a link on every leg (%s, witness)', async (_name, enter) => {
    for (const [source, uri] of [['youtu.be/dQw4w9WgXcQ', LINK], ['Regarde https://youtu.be/dQw4w9WgXcQ', LINK],
      ['https://youtu.be/dQw4w9WgXcQ?t=42', 'https://youtu.be/dQw4w9WgXcQ?t=42']] as const) {
      const seen = await study(enter, source);
      expect(seen.remote, source).toEqual([uri, uri, uri, uri]);
      expect(seen.local, source).toEqual([]);
      expect(seen.sent, source).toEqual([{ kind: 'youtube', uri, bytes: undefined }]);
    }
    const direct = await study(enter, 'https://exemple.invalid/film.mp4');
    expect(direct.remote).toEqual(['https://exemple.invalid/film.mp4', 'https://exemple.invalid/film.mp4']);
    expect(direct.sent).toEqual([{ kind: 'url', uri: 'https://exemple.invalid/film.mp4', bytes: undefined }]);
  });

  it.each(enters)('a path that does not exist is never taken for a link (%s)', async (_name, enter) => {
    for (const source of ['/youtu.be/dQw4w9WgXcQ', '//youtu.be/dQw4w9WgXcQ', '\\youtu.be\\dQw4w9WgXcQ', '/youtube.com/shorts/dQw4w9WgXcQ',
      'youtube.com/shorts\\dQw4w9WgXcQ', 'file:///youtu.be/dQw4w9WgXcQ', '/films/archive youtu.be/dQw4w9WgXcQ',
      'youtu.be/2026-01-01a/clip.mp4', 'youtube.com/shorts/dQw4w9WgXcQ/extrait.mp4']) {
      const seen = await study(enter, source);
      expect(seen.result, source).toHaveProperty('error');
      expect([seen.remote, seen.local, seen.sent], source).toEqual([[], [], []]);
    }
    // Outside the project, the limited session says so.
    expect(await inSession(() => understandVideo({ source: '/youtu.be/dQw4w9WgXcQ' }, { outDir: path.join(base, 'v') })))
      .toHaveProperty('error', expect.stringMatching(/workspace/i));
  });

  it('a link of the project does not lead out of it, and a protected path stays closed', async () => {
    const film = (dir: string) => { const file = path.join(dir, 'film.mp4'); fs.writeFileSync(file, 'film'); return file; };
    const outside = film(session);
    const inside = film(host);
    const link = (name: string, target: string) => { fs.symlinkSync(target, path.join(host, name)); return name; };
    const cloud = async (source: Parameters<typeof understandVideoCloud>[0]) => {
      const sent: unknown[] = [];
      const outcome = await understandVideoCloud(source, undefined, {
        env: { GEMINI_API_KEY: 'factice' }, callGemini: async ({ parts }) => { sent.push(parts); return 'réponse'; },
      });
      return { outcome, sent };
    };
    const locked = path.join(os.homedir(), '.ssh', 'film.mp4');
    fs.mkdirSync(path.dirname(locked), { recursive: true });
    fs.writeFileSync(locked, 'film');
    // Reached through a link of the project, directly, or through a link placed elsewhere.
    const elsewhere = path.join(base, 'ailleurs.mp4');
    fs.symlinkSync(locked, elsewhere);
    for (const enter of [inHost, movedHost]) {
      const up = enter === movedHost ? '../' : '';
      for (const source of [`${up}${enter === inHost ? link('sortie.mp4', outside) : 'sortie.mp4'}`, locked, pathToFileURL(locked).href, elsewhere]) {
        const seen = await study(enter, source);
        expect(seen.result, source).toHaveProperty('error', expect.stringMatching(/symlink|protected/i));
        expect([seen.remote, seen.local, seen.sent], source).toEqual([[], [], []]);
        const direct = await enter(() => cloud(source));
        expect(direct.outcome, source).toMatchObject({ ok: false, reason: expect.stringMatching(/symlink|protected/i) });
        expect(direct.sent, source).toEqual([]);
      }
    }
    expect((await cloud({ kind: 'file', location: locked })).sent).toEqual([]);
    // Witnesses: a link inside the project, and a film elsewhere named by the user on the host.
    for (const [source, full] of [[link('interne.mp4', inside), path.join(host, 'interne.mp4')], [outside, outside]] as const) {
      expect((await study(inHost, source)).local, source).toEqual([full, full]);
      expect((await cloud(source)).sent, source).toHaveLength(1);
    }
  });

  it('spaces around a source do not change what it is', () => {
    const file = path.join(host, 'hote.md');
    for (const [source, expected] of [
      ['https://exemple.invalid/film.mp4', { kind: 'url', location: 'https://exemple.invalid/film.mp4' }],
      ['https://youtu.be/dQw4w9WgXcQ?t=42', { kind: 'youtube', location: 'https://youtu.be/dQw4w9WgXcQ?t=42' }],
      [pathToFileURL(file).href, { kind: 'file', location: file }], ['hote.md', { kind: 'file', location: file }],
    ] as const) {
      expect(resolveVideoSource(source), source).toEqual(expected);
      expect(resolveVideoSource(`  ${source}\n`), source).toEqual(expected);
    }
  });

  it('finds a link pasted from a formatted text, and only its own', async () => {
    for (const source of ['[Démo](https://youtu.be/dQw4w9WgXcQ)', '[https://youtu.be/dQw4w9WgXcQ](https://youtu.be/dQw4w9WgXcQ)',
      '`https://youtu.be/dQw4w9WgXcQ`', '**https://youtu.be/dQw4w9WgXcQ**', '“https://youtu.be/dQw4w9WgXcQ”', 'vidéo:https://youtu.be/dQw4w9WgXcQ']) {
      expect(new Set((await study(inHost, source)).remote), source).toEqual(new Set([LINK]));
    }
    for (const source of ['Voir https://exemple.invalid/https://youtu.be/dQw4w9WgXcQ', 'exemple.invalid/https://youtu.be/dQw4w9WgXcQ',
      '[Démo](https://exemple.invalid/https://youtu.be/dQw4w9WgXcQ)']) {
      expect((await study(inHost, source)).remote, source).toEqual([]);
    }
  });
});

it.each(['screenshot', 'pdf'] as const)('browser %s respects the protected files of the host project too', async (action) => {
  execFileSync('git', ['init', '-q'], { cwd: host });
  const manager = getBrowserManager();
  vi.spyOn(manager, 'isLaunched').mockReturnValue(true);
  vi.spyOn(manager, action).mockResolvedValue(Buffer.from('page') as never);
  const handler = newHandler();
  for (const cwd of [undefined, path.join(host, 'sous')]) {
    if (cwd) handler.restoreWorkingDirectory(cwd, host);
    for (const outputPath of [path.join(host, '.git', 'hooks', 'essai'), path.join(host, '.codebuddy', 'hooks.json'), path.join(session, 'x.png')]) {
      expect((await run(handler, 'browser', { action, outputPath })).success, outputPath).toBe(false);
      expect(fs.existsSync(outputPath), outputPath).toBe(false);
    }
    // The `.env` of a project may be created by every writer: browser has no rule of its own.
    const env = path.join(host, 'sous', '.env');
    expect((await run(handler, 'browser', { action, outputPath: env })).success)
      .toBe((await run(handler, 'create_file', { path: `${env}.local`, content: 'x' })).success);
    fs.rmSync(`${env}.local`, { force: true });
    const result = await run(handler, 'browser', { action, outputPath: 'capture.png' });
    expect(result.success, result.error).toBe(true);
    expect(fs.existsSync(path.join(cwd ?? host, 'capture.png'))).toBe(true);
  }
});

it('browser creates the folder of a capture, once its path is accepted', async () => {
  const manager = getBrowserManager();
  vi.spyOn(manager, 'isLaunched').mockReturnValue(true);
  vi.spyOn(manager, 'screenshot').mockResolvedValue(Buffer.from('page') as never);
  const handler = newHandler();
  handler.setWorkingDirectory(session);
  const shoot = (outputPath: string) => run(handler, 'browser', { action: 'screenshot', outputPath });
  const inside = await shoot('captures/du/jour/a.png');
  expect(inside.success, inside.error).toBe(true);
  expect(fs.readFileSync(path.join(session, 'captures', 'du', 'jour', 'a.png'), 'utf8')).toBe('page');
  expect((await shoot(path.join(host, 'captures', 'a.png'))).success).toBe(false);
  expect(fs.existsSync(path.join(host, 'captures'))).toBe(false);
});

it('browser uploads only files the workspace may read, alone or in a batch', async () => {
  const manager = getBrowserManager();
  vi.spyOn(manager, 'isLaunched').mockReturnValue(true);
  const sent: string[][] = [];
  vi.spyOn(manager, 'uploadFiles').mockImplementation(async ({ files }) => { sent.push(files); });
  const tool = getBrowserTool();
  for (const dir of [host, session]) fs.writeFileSync(path.join(dir, '.env'), 'CLE=factice');
  const upload = (files: string[]) => ({ action: 'upload_files' as const, ref: 1, files });
  const inHost = <T>(work: () => T) => work();
  for (const [enter, here, elsewhere] of [[inSession, session, host], [inHost, host, session]] as const) {
    const name = `${path.basename(here)}.md`;
    for (const wrap of [(input: unknown) => input, (input: unknown) => ({ action: 'batch', actions: [input] })]) {
      const ask = (files: string[]) => enter(() => tool.execute(wrap(upload(files)) as never)) as Promise<Result>;
      sent.length = 0;
      const accepted = await ask([name]);
      expect(accepted.success, accepted.error).toBe(true);
      expect(sent).toEqual([[path.join(here, name)]]);
      sent.length = 0;
      for (const files of [[path.join(elsewhere, `${path.basename(elsewhere)}.md`)], ['.env'], [name, '.env'], ['../../../../../../etc/hostname']]) {
        expect((await ask(files)).success, files.join()).toBe(false);
      }
      expect(sent).toEqual([]);
    }
  }
});

it('plan finds the graph of a project whatever the spelling of its root', () => {
  const tool = new PlanTool();
  const graph = { getStats: () => ({ tripleCount: 1 }) } as never;
  tool.setGraph(graph, `${session}${path.sep}`);
  expect(inSession(() => (tool as unknown as { graph: unknown }).graph)).toBe(graph);
});

describe('computer_control macros', () => {
  const play = async (steps: unknown[]) => {
    const tool = new ComputerControlTool();
    const saved: unknown[] = [];
    vi.spyOn(tool as unknown as { saveAppDocument(input: { filePath: string }): Promise<unknown> }, 'saveAppDocument')
      .mockImplementation(async (input) => { saved.push(input.filePath); return { success: true, output: 'ok' }; });
    const result = await inSession(() => tool.execute({ action: 'macro', steps, confirmDangerous: true } as never)) as Result;
    return { result, saved };
  };
  const save = (filePath: string) => ({ action: 'save_app_document', appName: 'notepad', filePath, confirmDangerous: true });

  it('refuses a macro directly inside another', async () => {
    const { result, saved } = await play([{ action: 'macro', steps: [save(path.join(host, 'x.txt'))] }]);
    expect(result.success).toBe(false);
    expect(saved).toEqual([]);
  });

  it('checks the steps of a macro recorded by a step, then played', async () => {
    const record = (filePath: string) => play([
      { action: 'save_macro', macroName: 'essai', steps: [save(filePath)] }, { action: 'play_macro', macroName: 'essai' },
    ]);
    expect((await record(path.join(host, 'x.txt'))).saved).toEqual([]);
    const inside = await record('x.txt');
    expect(inside.result.success, inside.result.error).toBe(true);
    expect(inside.saved).toEqual([path.join(session, 'x.txt')]);
  });
});
