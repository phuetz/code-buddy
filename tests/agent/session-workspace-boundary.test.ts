/**
 * The session may work outside the directory of the host process (Cowork,
 * server, --resume). Its own files are allowed whatever the form of the path;
 * everything around it stays refused.
 */
import { directoryLink } from '../setup/platform-fixtures.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { getLSPClient } from '../../src/lsp/lsp-client.js';
import { MorphEditorTool } from '../../src/tools/morph-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

const originalCwd = process.cwd();
let hostRoot: string;
let base: string;
let session: string;
let host: string;
let checkpoints: CheckpointManager;
let handler: ToolHandler;

beforeEach(() => {
  resetWorkspaceIsolation();
  base = makeTmpDir('frontiere-');
  session = path.join(base, 'projet');
  fs.mkdirSync(session);
  // The host must sit outside the system's read-only temp allowlist.
  hostRoot = makeTmpDir('frontiere-hote-', process.env.CODEBUDDY_TEST_HOST_PARENT ?? repoScratchRoot(originalCwd));
  process.chdir(hostRoot);
  host = makeTmpDir('app-', hostRoot);
  const fromRepo = path.relative(fs.realpathSync.native(process.cwd()), session);
  expect(fromRepo === '..' || fromRepo.startsWith(`..${path.sep}`) || path.isAbsolute(fromRepo)).toBe(true);
  // Even an approved call must respect the boundary.
  vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  checkpoints = new CheckpointManager({ workingDirectory: process.cwd() });
  handler = new ToolHandler({
    checkpointManager: checkpoints,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn() } as never,
    repairCoordinator: { isRepairEnabled: () => false } as never,
  });
  handler.setWorkingDirectory(session);
});
afterEach(async () => {
  vi.restoreAllMocks();
  resetWorkspaceIsolation();
  await removeTmpDirAsync(base);
  process.chdir(originalCwd);
  await removeTmpDirAsync(hostRoot);
});

async function run(name: string, args: Record<string, unknown>, streaming = false) {
  const call = { id: `f-${Math.random()}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
  if (!streaming) return handler.executeTool(call);
  const stream = handler.executeToolStreaming(call);
  let step = await stream.next();
  while (!step.done) step = await stream.next();
  return step.value;
}
const document = (outputPath: string, key = 'outputPath') => ({ type: 'docx', title: 'T', content: 'Bonjour', [key]: outputPath });
/** Every writer, given one path. `docx` paths are for generate_document. */
const writers: Array<[string, (file: string) => Promise<{ success: boolean; error?: string }>]> = [
  ['create_file', file => run('create_file', { path: `${file}.txt`, content: 'x' })],
  ['generate_document', file => run('generate_document', document(`${file}.docx`))],
  ['generate_document en flux', file => run('generate_document', document(`${file}.docx`), true)],
];
const written = (file: string) => fs.existsSync(`${file}.txt`) || fs.existsSync(`${file}.docx`);

describe('absolute path inside the session', () => {
  it.each(writers)('%s writes, and undo removes the file', async (_name, write) => {
    const file = path.join(session, 'sous', 'neuf');
    const result = await write(file);
    expect(result.success, result.error).toBe(true);
    expect(written(file)).toBe(true);
    expect(checkpoints.undoLast().success).toBe(true);
    expect(written(file)).toBe(false);
  });

  it.each([
    ['str_replace_editor', (file: string) => ({ path: file, old_str: 'avant', new_str: 'après' })],
    ['multi_edit', (file: string) => ({ file_path: file, edits: [{ old_string: 'avant', new_string: 'après' }] })],
  ])('%s edits, and undo restores the text', async (name, args) => {
    const file = path.join(session, 'e.txt');
    fs.writeFileSync(file, 'avant\n');
    const result = await run(name, args(file));
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('après\n');
    expect(checkpoints.undoLast().success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('avant\n');
  });

  it('accepts the real path of a session opened through a link', async () => {
    const link = path.join(base, 'lien-projet');
    fs.symlinkSync(session, link, directoryLink);
    handler.setWorkingDirectory(link);
    const result = await run('create_file', { path: path.join(session, 'reel.txt'), content: 'x' });
    expect(result.success, result.error).toBe(true);
  });
});

describe('what stays refused', () => {
  it.each(writers)('%s: outside, neighbour with the same prefix, parent, protected files', async (_name, write) => {
    fs.mkdirSync(path.join(session, '.git'));
    fs.mkdirSync(`${session}-voisin`);
    for (const file of [
      path.join(base, 'dehors'),
      path.join(`${session}-voisin`, 'x'),
      path.join('..', 'dehors'),
      path.join(session, '.git', 'x'),
      path.join(session, 'sous', '..', '..', 'dehors'),
    ]) {
      const result = await write(file);
      expect(result.success, file).toBe(false);
      expect(written(path.resolve(session, file)), file).toBe(false);
    }
  });

  it.each(writers)('%s: a link that leaves the session', async (_name, write) => {
    fs.mkdirSync(path.join(base, 'cible'));
    fs.symlinkSync(path.join(base, 'cible'), path.join(session, 'lien'), directoryLink);
    for (const file of [path.join(session, 'lien', 'x'), path.join('lien', 'x')]) {
      const result = await write(file);
      expect(result.success, file).toBe(false);
    }
    expect(fs.readdirSync(path.join(base, 'cible'))).toEqual([]);
  });
});

/**
 * The session replaces the directory of the host process: a tool that ignores
 * it reads or writes the files of the application instead of the project.
 */
describe('the host directory is outside the session', () => {
  const conflict = '<<<<<<< a\nnous\n=======\neux\n>>>>>>> b\n';
  /** The three ways to reach a host file from the session. */
  const reach = (file: string): string[] => {
    const link = path.join(session, 'vers-hote');
    if (!fs.existsSync(link)) fs.symlinkSync(path.dirname(file), link, directoryLink);
    return [file, path.relative(session, file), path.join('vers-hote', path.basename(file))];
  };

  it.each(writers)('%s refuses it', async (_name, write) => {
    for (const file of reach(path.join(host, 'neuf'))) {
      const result = await write(file);
      expect(result.success, file).toBe(false);
    }
    expect(fs.readdirSync(host)).toEqual([]);
  });

  it.each([
    ['str_replace_editor', 'path', { old_str: 'avant', new_str: 'après' }],
    ['multi_edit', 'file_path', { edits: [{ old_string: 'avant', new_string: 'après' }] }],
    ['resolve_conflicts', 'file_path', { strategy: 'theirs' }],
    ['view_file', 'path', {}],
    ['csv_analyze', 'path', {}],
  ])('%s refuses it', async (name, key, args) => {
    const file = path.join(host, 'h.txt');
    const before = `avant\n${conflict}`;
    fs.writeFileSync(file, before);
    for (const target of reach(file)) {
      const result = await run(name, { [key]: target, ...args });
      expect(result.success, target).toBe(false);
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('list_directory refuses it, as well as the rest of the machine', async () => {
    fs.writeFileSync(path.join(host, 'h.txt'), 'x');
    const targets = reach(path.join(host, 'h.txt')).map(file => path.dirname(file));
    for (const target of [...targets, '/etc', '../../../..']) {
      const result = await run('list_directory', { path: target });
      expect(result.success, target).toBe(false);
    }
  });

  it('list_directory, csv_analyze and resolve_conflicts work in the session', async () => {
    fs.writeFileSync(path.join(session, 'donnees.csv'), 'a,b\n1,2\n');
    fs.writeFileSync(path.join(session, 'c.txt'), conflict);
    const list = await run('list_directory', {}) as { success: boolean; output?: string };
    expect(list.output).toContain('donnees.csv');
    expect((await run('csv_analyze', { path: 'donnees.csv' })).success).toBe(true);
    const resolved = await run('resolve_conflicts', { file_path: 'c.txt', strategy: 'theirs' });
    expect(resolved.success, resolved.error).toBe(true);
    expect(fs.readFileSync(path.join(session, 'c.txt'), 'utf8').trim()).toBe('eux');
  });

  it('resolve_conflicts refuses .git', async () => {
    execFileSync('git', ['init', '-q'], { cwd: session });
    const file = path.join(session, '.git', 'note');
    fs.writeFileSync(file, conflict);
    const result = await run('resolve_conflicts', { file_path: '.git/note', strategy: 'ours' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('.git');
    expect(fs.readFileSync(file, 'utf8')).toBe(conflict);
  });

  it('codebase_replace changes the project, not the application', async () => {
    const marker = `marqueur${path.basename(host).replace(/\W/g, '')}`;
    fs.writeFileSync(path.join(session, 'a.txt'), marker);
    const appFile = path.join(process.cwd(), `${marker}.txt`);
    fs.writeFileSync(appFile, marker);
    try {
      const result = await run('codebase_replace', { search_pattern: marker, replacement: 'neuf' });
      expect(result.success, result.error).toBe(true);
      expect(fs.readFileSync(path.join(session, 'a.txt'), 'utf8')).toBe('neuf');
      expect(fs.readFileSync(appFile, 'utf8')).toBe(marker);
    } finally { fs.unlinkSync(appFile); }
  });

  it('git works on the repository of the session', async () => {
    execFileSync('git', ['init', '-q', '-b', 'branche-session'], { cwd: session });
    fs.writeFileSync(path.join(session, 'nouveau.txt'), 'x');
    const result = await run('git', { operation: 'status' }) as { success: boolean; output?: string; error?: string };
    expect(result.success, result.error).toBe(true);
    expect(result.output).toContain('nouveau.txt');
    const added = await run('git', { operation: 'add', args: { files: ['nouveau.txt'] } });
    expect(added.success, added.error).toBe(true);
    expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: session, encoding: 'utf8' }).trim()).toBe('nouveau.txt');
  });

  it.each([
    ['a host file', () => path.join(host, 'h.ts')],
    ['a file of .git', () => path.join(session, '.git', 'h.ts')],
  ])('lsp_rename writes nothing when the server also edits %s', async (_label, other) => {
    const file = path.join(session, 'a.ts');
    const extra = other();
    execFileSync('git', ['init', '-q'], { cwd: session });
    for (const target of [file, extra]) fs.writeFileSync(target, 'const vieux = 1;\n');
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
    const edit = [{ range, newText: 'neuf' }];
    const client = getLSPClient();
    vi.spyOn(client, 'detectLanguage').mockReturnValue('typescript' as never);
    vi.spyOn(client, 'prepareRename').mockResolvedValue({ range, placeholder: 'vieux' } as never);
    const rename = vi.spyOn(client, 'rename');
    rename.mockResolvedValue({ changes: { [pathToFileURL(file).href]: edit, [pathToFileURL(extra).href]: edit } } as never);
    const refused = await run('lsp_rename', { file_path: file, line: 1, character: 7, new_name: 'neuf' });
    expect(refused.success).toBe(false);
    for (const target of [file, extra]) expect(fs.readFileSync(target, 'utf8')).toBe('const vieux = 1;\n');

    rename.mockResolvedValue({ changes: { [pathToFileURL(file).href]: edit } } as never);
    const accepted = await run('lsp_rename', { file_path: 'a.ts', line: 1, character: 7, new_name: 'neuf' });
    expect(accepted.success, accepted.error).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('const neuf = 1;\n');
  });

  it('generate_document embeds the images of the session only', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(path.join(host, 'prive.png'), png);
    fs.writeFileSync(path.join(session, 'projet.png'), png);
    const images = [...reach(path.join(host, 'prive.png')), 'projet.png'].map(file => `![x](${file})`).join('\n\n');
    const result = await run('generate_document', { type: 'docx', title: 'T', content: images, outputPath: 'r.docx' }) as
      { success: boolean; error?: string; data?: { embeddedImages: Array<{ path: string }> } };
    expect(result.success, result.error).toBe(true);
    expect(result.data!.embeddedImages.map(image => path.basename(image.path))).toEqual(['projet.png']);
  });

  it.each([
    ['pdf', 'extract', 'a.pdf'],
    ['document', 'read', 'a.docx'],
    ['archive', 'list', 'a.zip'],
    ['audio', 'info', 'a.wav'],
    ['video', 'info', 'a.mp4'],
    ['ocr', 'extract', 'a.png'],
    ['qr', 'decode', 'a.png'],
    ['clipboard', 'copy_file_content', 'a.txt'],
    ['markdown_convert', '', 'a.html'],
  ])('%s %s does not read it', async (name, operation, file) => {
    fs.writeFileSync(path.join(host, file), 'contenu de l hôte');
    for (const target of reach(path.join(host, file))) {
      const result = await run(name, { operation, path: target, source: target });
      expect(result.success, target).toBe(false);
      expect(result.error, target).toMatch(/outside (the )?workspace/i);
    }
  });

  it('qr writes its file in the session', async () => {
    const before = fs.existsSync(path.join(process.cwd(), '.codebuddy', 'qrcodes'));
    const result = await run('qr', { operation: 'generate', data: 'bonjour', format: 'svg' });
    expect(result.success, result.error).toBe(true);
    expect(fs.readdirSync(path.join(session, '.codebuddy', 'qrcodes'))).toHaveLength(1);
    expect(fs.existsSync(path.join(process.cwd(), '.codebuddy', 'qrcodes'))).toBe(before);
  });

  it('edit_file refuses it before the text is sent to the service', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: {} });
    const file = path.join(host, 'h.txt');
    fs.writeFileSync(file, 'avant');
    const editor = new MorphEditorTool('clé-de-test');
    const result = await getWorkspaceIsolation().sessionScope(session, session)(() => editor.editFile(file, 'x', 'après'));
    expect(result.success).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('an extra root granted by the user stays open', async () => {
    getWorkspaceIsolation().addAllowedPath(host);
    const result = await run('create_file', { path: path.join(host, 'accorde.txt'), content: 'x' });
    expect(result.success, result.error).toBe(true);
  });

  it('moving inside the session keeps the whole session open', async () => {
    fs.mkdirSync(path.join(session, 'sous'));
    await run('bash', { command: 'cd sous' });
    expect(handler.getWorkingDirectory()).toBe(path.join(session, 'sous'));
    const result = await run('create_file', { path: '../a-cote.txt', content: 'x' });
    expect(result.success, result.error).toBe(true);
    expect(fs.existsSync(path.join(session, 'a-cote.txt'))).toBe(true);
  });
});

describe('a session on the host directory keeps the host rules', () => {
  beforeEach(() => handler.setWorkingDirectory(process.cwd()));

  it('an absolute path elsewhere in the host is accepted', async () => {
    const file = path.join(path.dirname(host), `${path.basename(host)}-voisin.txt`);
    const result = await run('create_file', { path: file, content: 'x' });
    expect(result.success, result.error).toBe(true);
    fs.unlinkSync(file);
  });

  it('an approved listing outside is accepted', async () => {
    expect((await run('list_directory', { path: process.platform === 'win32' ? process.env.SystemRoot : '/etc' })).success).toBe(true);
  });
});

it.each([false, true])('generate_document accepts output_path (streaming: %s)', async (streaming) => {
  const result = await run('generate_document', document('alias.docx', 'output_path'), streaming);
  expect(result.success, result.error).toBe(true);
  expect(fs.existsSync(path.join(session, 'alias.docx'))).toBe(true);
  expect(checkpoints.undoLast().success).toBe(true);
  expect(fs.existsSync(path.join(session, 'alias.docx'))).toBe(false);
});
