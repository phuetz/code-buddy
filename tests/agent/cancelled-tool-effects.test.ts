/**
 * A cancelled turn must leave no trace on disk. These tests drive the real
 * tools and look at the files: an approval, a hook or a review that answers
 * after the cancellation may not start the action any more.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { codebaseReplace } from '../../src/tools/codebase-replace-tool.js';
import { executeGenerateDocument, executeGenerateDocumentStreaming } from '../../src/tools/document-generator.js';
import { AppServerTool } from '../../src/tools/app-server-tool.js';
import { ExportTool } from '../../src/tools/export-tool.js';
import { executeLspRename } from '../../src/tools/lsp-rename-tool.js';
import { MarkdownConvertTool } from '../../src/tools/markdown-convert.js';
import { getLSPClient } from '../../src/lsp/lsp-client.js';
import { GitTool } from '../../src/tools/git-tool.js';
import { runWithTurnSignal, streamWithTurnSignal } from '../../src/utils/turn-cancellation.js';
import { ConfirmationService, type ConfirmationOptions } from '../../src/utils/confirmation-service.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

// Pass-through spy: a process killed right after its start leaves no file, but
// it did start. Only the shell launches of the tools are counted.
const spawned = vi.hoisted(() => [] as string[]);
/** Called at each launch, to cancel the turn at an exact step. */
const launch = vi.hoisted(() => ({ on: null as ((command: string) => void) | null }));
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: (...args: unknown[]) => {
      const command = JSON.stringify(args.slice(0, 2));
      spawned.push(command);
      launch.on?.(command);
      return (original.spawn as (...values: unknown[]) => unknown)(...args);
    },
  };
});

type Hook = (name: string) => void | Promise<void>;

let dir: string;
let outside: string;
let service: ConfirmationService;
let controller: AbortController;
let checkpoints: CheckpointManager;
const ttyBefore = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

beforeEach(() => {
  dir = makeTmpDir('cancel-', repoScratchRoot(process.cwd()));
  outside = makeTmpDir('cancel-out-');
  vi.stubEnv('CODEBUDDY_HEADLESS', '');
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', '');
  resetPermissionModeManager();
  getPermissionModeManager().setMode('default');
  // The editors keep the service they were built with: reuse it, reset its state.
  service = ConfirmationService.getInstance();
  service.resetSession();
  controller = new AbortController();
  checkpoints = new CheckpointManager({ workingDirectory: dir });
});

afterEach(async () => {
  launch.on = null;
  service.setInteractiveBridge(null);
  service.removeAllListeners('confirmation-requested');
  if (ttyBefore) Object.defineProperty(process.stdin, 'isTTY', ttyBefore);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  vi.unstubAllEnvs();
  resetPermissionModeManager();
  await removeTmpDirAsync(dir);
  await removeTmpDirAsync(outside);
});

function makeHandler(hook: Hook = () => undefined): ToolHandler {
  const handler = new ToolHandler({
    checkpointManager: checkpoints,
    hooksManager: { executeHooks: async (name: string) => { await hook(name); return []; } } as never,
    marketplace: { executeTool: vi.fn() } as never,
    repairCoordinator: { isRepairEnabled: () => false } as never,
  });
  handler.setWorkingDirectory(dir);
  return handler;
}

async function run(handler: ToolHandler, name: string, args: Record<string, unknown>, streaming = false) {
  const call = { id: `cancel-${name}-${Math.random()}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
  const extra = { abortSignal: controller.signal };
  if (!streaming) return handler.executeTool(call, extra);
  const stream = handler.executeToolStreaming(call, extra);
  let step = await stream.next();
  while (!step.done) step = await stream.next();
  return step.value;
}

/** The user approves, but only after the turn was cancelled. */
function approveTooLate(cancelAt: (options: ConfirmationOptions) => boolean = () => true): ConfirmationOptions[] {
  const seen: ConfirmationOptions[] = [];
  service.setInteractiveBridge(async (options) => {
    seen.push(options);
    if (cancelAt(options)) {
      controller.abort();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return { confirmed: true };
  });
  return seen;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 150));

describe('approval given after the cancellation', () => {
  beforeEach(() => {
    // The editor owns its confirmation on an interactive terminal.
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  });

  it('create_file writes nothing', async () => {
    const seen = approveTooLate();
    const file = path.join(dir, 'nouveau.txt');
    const result = await run(makeHandler(), 'create_file', { path: file, content: 'x' });
    await settle();
    expect(seen).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('create_file still writes when the turn is not cancelled', async () => {
    approveTooLate(() => false);
    const file = path.join(dir, 'temoin.txt');
    const result = await run(makeHandler(), 'create_file', { path: file, content: 'x' });
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('x');
  });

  it('str_replace_editor and multi_edit leave the file unchanged', async () => {
    const file = path.join(dir, 'existant.txt');
    fs.writeFileSync(file, 'avant\n');
    approveTooLate(options => options.toolName === undefined);
    await run(makeHandler(), 'str_replace_editor', { path: file, old_str: 'avant', new_str: 'après' });
    await settle();
    expect(fs.readFileSync(file, 'utf8')).toBe('avant\n');

    controller = new AbortController();
    await run(makeHandler(), 'multi_edit', { file_path: file, edits: [{ old_string: 'avant', new_string: 'après' }] });
    await settle();
    expect(fs.readFileSync(file, 'utf8')).toBe('avant\n');
  });

  it('a pending terminal question is closed, and a late answer has no effect', async () => {
    const asked: ConfirmationOptions[] = [];
    service.on('confirmation-requested', options => asked.push(options));
    const file = path.join(dir, 'question.txt');
    const pending = run(makeHandler(), 'create_file', { path: file, content: 'x' });
    await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 10_000 });
    controller.abort();
    const outcome = await Promise.race([pending, settle().then(() => 'still waiting')]);
    expect(outcome).toMatchObject({ success: false });
    service.confirmOperation(true, false, asked[0]!.requestId);
    await settle();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('shell command approved after the cancellation', () => {
  // Without a sandbox every command needs an explicit approval.
  beforeEach(() => setSandboxCapabilityProbe(() => ({
    landlock: false, bubblewrap: false, seatbelt: false, docker: false, recommended: 'none',
  })));
  afterEach(() => setSandboxCapabilityProbe(null));

  it.each([['streaming', true], ['buffered', false]])('%s bash starts no process', async (_label, streaming) => {
    const seen = approveTooLate(options => options.operation.startsWith('Run command outside'));
    const marker = path.join(outside, 'marque');
    const result = await run(makeHandler(), 'bash', { command: `touch ${marker}` }, streaming);
    await settle();
    expect(seen.length, result.error).toBeGreaterThan(0);
    expect(result.success).toBe(false);
    expect(spawned.filter(command => command.includes(marker))).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('counts the process of an approved command (witness)', async () => {
    approveTooLate(() => false);
    const marker = path.join(outside, 'temoin');
    const result = await run(makeHandler(), 'bash', { command: `touch ${marker}` }, true);
    expect(result.success, result.error).toBe(true);
    expect(spawned.filter(command => command.includes(marker))).toHaveLength(1);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it.each([['streaming', true], ['buffered', false]])('%s bash does not follow a hook that outlasts the turn', async (_label, streaming) => {
    approveTooLate(() => false);
    const marker = path.join(dir, 'marque');
    const handler = makeHandler(async (name) => { if (name === 'pre-bash') controller.abort(); });
    await run(handler, 'bash', { command: 'touch marque' }, streaming);
    fs.mkdirSync(path.join(dir, 'sous'));
    await run(handler, 'bash', { command: 'cd sous' }, streaming);
    await settle();
    expect(fs.existsSync(marker)).toBe(false);
    expect(handler.getWorkingDirectory()).toBe(dir);
  });
});

describe('pre-edit hook that outlasts the turn', () => {
  const cancelInHook: Hook = (name) => { if (name === 'pre-edit') controller.abort(); };
  beforeEach(() => { approveTooLate(() => false); });

  it.each([
    ['create_file', { path: 'h.txt', content: 'x' }, false],
    ['apply_patch', { patch: '*** Begin Patch\n*** Add File: h.txt\n+x\n*** End Patch' }, false],
    ['generate_document', { type: 'docx', title: 'T', content: 'x', outputPath: 'h.docx' }, true],
  ])('%s writes nothing and keeps no orphan checkpoint', async (name, args, streaming) => {
    const absolute = 'outputPath' in args ? { ...args, outputPath: path.join(dir, args.outputPath) } : args;
    const result = await run(makeHandler(cancelInHook), name, absolute, streaming);
    await settle();
    expect(result.success).toBe(false);
    expect(fs.readdirSync(dir).filter(name => name !== '.codebuddy')).toEqual([]);
    expect(checkpoints.getCheckpoints()).toHaveLength(0);
  });
});

it('the diff review does not write after the cancellation', async () => {
  vi.stubEnv('CODEBUDDY_DIFF_REVIEW', 'static');
  const { maybeReviewGatedWrite } = await import('../../src/tools/review-gate-helper.js');
  const pending = runWithTurnSignal(controller.signal, () => maybeReviewGatedWrite({
    baseDirectory: dir, resolvedPath: path.join(dir, 'revu.ts'), displayPath: 'revu.ts',
    newContent: 'export const a = 1;\n', intent: 'test', originLabel: 'create_file',
  }));
  controller.abort();
  expect(await pending).toMatchObject({ gated: true, ok: false });
  expect(fs.existsSync(path.join(dir, 'revu.ts'))).toBe(false);
});

describe('tools that write after a wait of their own', () => {
  const inTurn = <T>(work: () => T): T => runWithTurnSignal(controller.signal, work);

  it('codebase_replace leaves the files alone when cancelled during its search', async () => {
    const file = path.join(outside, 'a.txt'); // `tmp/` of the repository is ignored by the search
    fs.writeFileSync(file, 'avant\n');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(outside);
    try {
      const pending = inTurn(() => codebaseReplace('avant', 'après'));
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled/);
      expect(fs.readFileSync(file, 'utf8')).toBe('avant\n');
      // Witness: the same call writes in a live turn.
      controller = new AbortController();
      await inTurn(() => codebaseReplace('avant', 'après'));
      expect(fs.readFileSync(file, 'utf8')).toBe('après\n');
    } finally { cwd.mockRestore(); }
  });

  it('lsp_rename leaves the files alone when the server answers too late', async () => {
    const file = path.join(dir, 'a.ts');
    fs.writeFileSync(file, 'const vieux = 1;\n');
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
    const client = getLSPClient();
    vi.spyOn(client, 'prepareRename').mockResolvedValue({ range, placeholder: 'vieux' } as never);
    vi.spyOn(client, 'rename').mockImplementation(async () => {
      controller.abort();
      return { changes: { [pathToFileURL(file).href]: [{ range, newText: 'neuf' }] } } as never;
    });
    const result = await inTurn(() => executeLspRename({ filePath: file, line: 1, character: 7, newName: 'neuf' }));
    expect(result.error).toContain('cancelled');
    expect(fs.readFileSync(file, 'utf8')).toBe('const vieux = 1;\n');
  });

  it('export writes nothing after the cancellation', async () => {
    const outputPath = path.join(dir, 'absent', 'export.md');
    const write = () => inTurn(() => new ExportTool().exportConversation([{ role: 'user', content: 'x' }], { format: 'markdown', outputPath }));
    controller.abort();
    expect((await write()).success).toBe(false);
    expect(fs.existsSync(path.dirname(outputPath))).toBe(false);
    controller = new AbortController();
    const pending = write();
    controller.abort();
    expect((await pending).success).toBe(false);
    expect(fs.existsSync(outputPath)).toBe(false);
    controller = new AbortController();
    expect((await write()).success).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('markdown_convert stops its converter', async () => {
    const outputPath = path.join(dir, 'sortie.md');
    const bin = path.join(dir, 'markitdown');
    fs.writeFileSync(bin, '#!/bin/sh\nsleep 1\necho x > "$3"\n', { mode: 0o755 });
    const source = path.join(dir, 'a.html');
    fs.writeFileSync(source, '<p>x</p>');
    const convert = () => inTurn(() => new MarkdownConvertTool({ bin }).convert({ source, outputPath }));
    const pending = convert();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    expect((await pending).success).toBe(false);
    expect(Date.now() - started).toBeLessThan(900);
    await new Promise(resolve => setTimeout(resolve, 1_200));
    expect(fs.existsSync(outputPath)).toBe(false);
    controller = new AbortController();
    const witness = await convert();
    expect(witness.success, witness.error).toBe(true);
  });

  it.each([['before its start', true], ['while it is awaited', false]])('app_server leaves no server: cancelled %s', async (_label, before) => {
    // The server names itself: the tool only knows the shell that launched it.
    const pidFile = path.join(dir, 'server.pid');
    const command = `"${process.execPath}" -e "require('fs').writeFileSync('server.pid', String(process.pid)); setInterval(() => {}, 1000)"`;
    const serverPid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0);
    const tool = new AppServerTool();
    spawned.length = 0;
    let started = Date.now();
    launch.on = line => {
      if (!line.includes('setInterval')) return;
      const poll = setInterval(() => {
        if (!serverPid()) return;
        clearInterval(poll);
        started = Date.now();
        controller.abort();
      }, 20);
      poll.unref();
    };
    const pending = inTurn(() => tool.start({ command, url: 'http://127.0.0.1:59871/', cwd: dir, timeoutMs: 20_000 }));
    if (before) controller.abort();
    try {
      const result = await pending;
      expect(result.success).toBe(false);
      expect(result.error).toContain('cancelled');
      expect(Date.now() - started).toBeLessThan(4_500);
      expect(spawned.filter(line => line.includes('setInterval'))).toHaveLength(before ? 0 : 1);
      for (const pid of (tool as unknown as { servers: Map<number, unknown> }).servers.keys()) {
        expect(() => process.kill(pid, 0)).toThrow();
      }
      const server = serverPid();
      expect(server > 0).toBe(!before);
      if (server) await vi.waitFor(() => expect(() => process.kill(server, 0)).toThrow(), { timeout: 3_000 });
    } finally { launch.on = null; }
  });

  describe('git', () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    let repo: string;
    let remote: string;
    beforeEach(() => {
      repo = path.join(outside, 'depot');
      remote = path.join(outside, 'distant.git');
      fs.mkdirSync(repo);
      git(outside, 'init', '--bare', '-q', remote);
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'config', 'user.email', 't@example.invalid');
      git(repo, 'config', 'user.name', 'Test');
      fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
      git(repo, 'add', 'a.txt');
      git(repo, 'commit', '-q', '-m', 'un');
      git(repo, 'remote', 'add', 'origin', remote);
      git(repo, 'push', '-q', '-u', 'origin', 'main');
      fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
      approveTooLate(() => false);
      // Commands allowed for the session: no question stops the sequence.
      service.setSessionFlag('bashCommands', true);
    });
    const commits = (cwd: string) => git(cwd, 'rev-list', '--count', 'main');
    const cancelAt = (verb: string) => { launch.on = command => { if (command.includes(`"${verb}"`)) controller.abort(); }; };
    const autoCommit = () => inTurn(() => new GitTool(repo).autoCommit({ message: 'deux', push: true }));

    it.each([
      ['status', '', '1', '1'],
      ['add', 'M  a.txt', '1', '1'],
      ['commit', '', '2', '1'],
    ])('stops after the %s in progress', async (verb, staged, local, pushed) => {
      cancelAt(verb);
      const result = await autoCommit().catch((error: Error) => ({ success: false, error: error.message }));
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('cancelled') });
      launch.on = null;
      expect(git(repo, 'diff', '--cached', '--name-only')).toBe(staged ? 'a.txt' : '');
      expect([commits(repo), commits(remote)]).toEqual([local, pushed]);
    });

    it('commits and publishes in a live turn (witness)', async () => {
      const result = await autoCommit();
      expect(result.success, result.error).toBe(true);
      expect([commits(repo), commits(remote)]).toEqual(['2', '2']);
    });
  });

  it.each(['docx', 'xlsx', 'pdf', 'pptx'])('generate_document (%s) creates neither the file nor its folder', async (type) => {
    const args = { type, title: 'T', content: '| a |\n|---|\n| 1 |', outputPath: path.join(dir, 'nouveau', `d.${type}`) };
    const pending = inTurn(() => executeGenerateDocument(args));
    controller.abort();
    expect((await pending).success).toBe(false);
    expect(fs.existsSync(path.join(dir, 'nouveau'))).toBe(false);

    controller = new AbortController();
    const stream = streamWithTurnSignal(controller.signal, executeGenerateDocumentStreaming(args));
    let step = await stream.next();
    while (!step.done) {
      if (step.value.includes('Parsing')) controller.abort();
      step = await stream.next();
    }
    expect(step.value.success).toBe(false);
    expect(fs.existsSync(path.join(dir, 'nouveau'))).toBe(false);

    // XLSX.writeFile() cannot save under ESM, with or without a turn (known defect).
    if (type === 'xlsx') return;
    controller = new AbortController();
    const witness = await inTurn(() => executeGenerateDocument(args));
    expect(witness.success, witness.error).toBe(true);
    expect(fs.existsSync(args.outputPath)).toBe(true);
  });
});
