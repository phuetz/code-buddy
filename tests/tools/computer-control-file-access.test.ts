/**
 * Which files each desktop action may touch. The Office automation is simulated;
 * the paths are checked on real folders, outside the system temporary directory
 * except where that is the point.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_FILE_ACCESS, ComputerControlTool, type ComputerAction } from '../../src/tools/computer-control-tool.js';
import { ViewFileTool } from '../../src/tools/registry/text-editor-tools.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

// A refused path also triggers an asynchronous speech notification. Do not
// launch hundreds of PowerShell processes (or speak) while testing file access.
vi.mock('child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: (file: string, ...args: unknown[]) => {
      if (file === 'powershell' && Array.isArray(args[0]) &&
        args[0].some(arg => typeof arg === 'string' && arg.includes('System.Speech'))) return;
      return Reflect.apply(actual.execFile, actual, [file, ...args]);
    },
  };
});

type Result = { success: boolean; error?: string };
const source = fs.readFileSync(path.join(process.cwd(), 'src', 'tools', 'computer-control-tool.ts'), 'utf8');

describe('inventory of the actions, read from the code', () => {
  const union = /export type ComputerAction =([\s\S]*?);/.exec(source)![1]!;
  const actions = [...union.matchAll(/'(\w+)'/g)].map(match => match[1]!);
  /** Body of a private method, up to the next one. */
  const body = (method: string) => new RegExp(`private async ${method}\\([\\s\\S]*?\\n  }\\n`).exec(source)?.[0] ?? '';
  const handlers = [...source.matchAll(/case '(\w+)':\s*\n\s*return run\(\(\) => this\.(\w+)\(/g)].map(match => [match[1]!, match[2]!] as const);

  it('sees the actions and their methods (witness)', () => {
    expect(actions.length).toBeGreaterThan(80);
    expect(actions).toEqual(expect.arrayContaining(['snapshot', 'save_app_document', 'excel_get_cell', 'check_permission']));
    expect(handlers.length).toBeGreaterThan(50);
    expect(body('saveAppDocument')).toContain('writeFile');
  });

  it('classifies every action, and no other', () => {
    expect(Object.keys(ACTION_FILE_ACCESS).sort()).toEqual([...new Set(actions)].sort());
  });

  it('gives an access to every action whose method uses a file', () => {
    const using = handlers.filter(([, method]) => /input\.(?:filePath|saveAsPath)/.test(body(method)));
    expect(using.length).toBeGreaterThan(10);
    for (const [action] of using) expect(ACTION_FILE_ACCESS[action as ComputerAction], action).not.toBe('none');
    const saving = handlers.filter(([, method]) => /writeFile\(|operation: '(?:save|setCell|addSlide|setText|typeText)'/.test(body(method)));
    expect(saving.length).toBeGreaterThanOrEqual(8);
    for (const [action] of saving) if (action !== 'export_audit_log') expect(ACTION_FILE_ACCESS[action as ComputerAction], action).toBe('write');
  });
});

describe('paths of the actions', () => {
  let base: string;
  let host: string;
  let session: string;
  let shared: string;
  let before: string;
  let seen: Array<{ filePath?: string; saveAsPath?: string }>;
  let tool: ComputerControlTool;
  // These matrices repeat real file checks for both scopes and macro playback.
  const matrixTimeout = process.platform === 'darwin' ? 120_000 : undefined;
  const actionsOf = (access: string) => (Object.keys(ACTION_FILE_ACCESS) as ComputerAction[]).filter(action => ACTION_FILE_ACCESS[action] === access);
  const limited = <T>(work: () => T): T => getWorkspaceIsolation().sessionScope(session, session)(work);
  const plain = <T>(work: () => T): T => work();

  beforeEach(() => {
    resetWorkspaceIsolation();
    before = process.cwd();
    base = fs.realpathSync(makeTmpDir('bureau-', repoScratchRoot(before)));
    shared = fs.realpathSync(makeTmpDir('bureau-lecture-', os.tmpdir()));
    host = path.join(base, 'hote');
    session = path.join(base, 'session');
    for (const dir of [host, session]) {
      fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.codebuddy'));
      fs.writeFileSync(path.join(dir, 'a.xlsx'), 'x');
    }
    fs.writeFileSync(path.join(shared, 'modele.xlsx'), 'x');
    process.chdir(host);
    getWorkspaceIsolation({ workspaceRoot: host });
    seen = [];
    tool = new ComputerControlTool();
    const internals = tool as unknown as Record<string, unknown>;
    internals.ensureAutomationInitialized = async () => undefined;
    for (const [, method] of source.matchAll(/case '\w+':\s*\n\s*return run\(\(\) => this\.(\w+)\(/g)) {
      if (['executeMacro', 'saveMacro', 'playMacro'].includes(method!)) continue;
      internals[method!] = async (input: { filePath?: string; saveAsPath?: string }) => { seen.push(input); return { success: true, output: 'ok' }; };
    }
  });
  afterEach(async () => {
    process.chdir(before);
    vi.restoreAllMocks();
    resetWorkspaceIsolation();
    await removeTmpDirAsync(base);
    await removeTmpDirAsync(shared);
  });
  const act = (enter: typeof plain, action: ComputerAction, paths: Record<string, unknown>) =>
    enter(() => tool.execute({ action, appName: 'notepad', cell: 'A1', confirmDangerous: true, ...paths } as never)) as Promise<Result>;

  it('a write is checked in the host project as in a limited session', async () => {
    for (const [enter, here, elsewhere] of [[plain, () => host, () => session], [limited, () => session, () => host]] as const) {
      for (const action of actionsOf('write')) {
        for (const key of ['filePath', 'saveAsPath']) {
          for (const target of ['.git/hooks/essai', '.codebuddy/hooks.json', path.join(elsewhere(), 'b.xlsx'), path.join(shared, 'b.xlsx')]) {
            expect((await act(enter, action, { [key]: target })).success, `${action} ${key} ${target}`).toBe(false);
          }
          expect(seen).toEqual([]);
          const result = await act(enter, action, { [key]: 'neuf.xlsx' });
          expect(result.success, `${action}: ${result.error}`).toBe(true);
          expect(seen.pop()).toMatchObject({ [key]: path.join(here(), 'neuf.xlsx') });
        }
      }
    }
  }, matrixTimeout);

  it('a macro replayed from the disk is checked too', async () => {
    const steps = (filePath: string) => [{ action: 'save_app_document', appName: 'notepad', filePath, confirmDangerous: true }];
    for (const [name, filePath, accepted] of [['bon', 'neuf.txt', true], ['mauvais', '.git/hooks/essai', false]] as const) {
      await act(plain, 'save_macro', { macroName: name, steps: steps(filePath) });
      expect((await act(plain, 'play_macro', { macroName: name })).success, name).toBe(accepted);
    }
    expect(seen.map(input => input.filePath)).toEqual([path.join(host, 'neuf.txt')]);
  });

  it('a read accepts what view_file accepts and refuses the rest, in the host project as in a limited session', async () => {
    for (const dir of [host, session]) {
      fs.writeFileSync(path.join(dir, '.env'), 'CLE=factice');
      fs.writeFileSync(path.join(dir, '.env.example'), 'CLE=');
    }
    fs.writeFileSync(path.join(shared, '.env'), 'CLE=factice');
    for (const [enter, here, elsewhere] of [[plain, host, session], [limited, session, host]] as const) {
      fs.symlinkSync(path.join(elsewhere, 'a.xlsx'), path.join(here, 'lien.xlsx'));
      const files: Array<[string, boolean]> = [
        ['a.xlsx', true], ['.env.example', true], [path.join(shared, 'modele.xlsx'), true],
        ['.env', false], [path.join(shared, '.env'), false], ['lien.xlsx', false],
        [path.join(elsewhere, 'a.xlsx'), false], [path.join(elsewhere, '.env'), false],
      ];
      for (const [filePath, accepted] of files) {
        const full = path.resolve(here, filePath);
        const viewed = await enter(() => new ViewFileTool().execute({ path: full }, { cwd: here }));
        expect(viewed.success, `view_file ${filePath}: ${viewed.error}`).toBe(accepted);
        for (const action of actionsOf('read')) {
          const macro = { action, appName: 'notepad', cell: 'A1', filePath, confirmDangerous: true };
          await act(enter, 'save_macro', { macroName: 'lecture', steps: [macro] });
          for (const [name, paths] of [[action, { filePath }], ['macro', { steps: [macro] }], ['play_macro', { macroName: 'lecture' }]] as const) {
            const result = await act(enter, name, paths);
            const what = `${name} ${action} ${filePath}`;
            expect(result.success, `${what}: ${result.error}`).toBe(accepted);
            expect(seen.map(input => input.filePath), what).toEqual(accepted ? [full] : []);
            seen.length = 0;
          }
        }
      }
    }
  }, matrixTimeout);

  it('saving under another name only reads the first document', async () => {
    const saving = ['excel_save_workbook', 'powerpoint_save_presentation', 'word_save_document'] as const;
    const model = path.join(shared, 'modele.xlsx');
    for (const [enter, here, elsewhere] of [[plain, host, session], [limited, session, host]] as const) {
      for (const action of saving) {
        const result = await act(enter, action, { filePath: model, saveAsPath: 'copie.xlsx' });
        expect(result.success, `${action}: ${result.error}`).toBe(true);
        expect(seen.pop()).toMatchObject({ filePath: model, saveAsPath: path.join(here, 'copie.xlsx') });
        for (const paths of [{ filePath: model }, { filePath: model, saveAsPath: path.join(shared, 'b.xlsx') },
          { filePath: path.join(shared, 'absent.xlsx'), saveAsPath: 'copie.xlsx' }, { filePath: path.join(elsewhere, 'a.xlsx'), saveAsPath: 'copie.xlsx' }]) {
          expect((await act(enter, action, paths)).success, `${action} ${JSON.stringify(paths)}`).toBe(false);
        }
      }
      // Notepad ignores the second name: its document is written.
      expect((await act(enter, 'save_app_document', { filePath: model, saveAsPath: 'copie.xlsx' })).success).toBe(false);
      expect(seen).toEqual([]);
    }
  }, matrixTimeout);

  it('an Office action that writes opens the document first: it must be allowed to read it too', async () => {
    const office = actionsOf('write').filter(action => action !== 'save_app_document');
    expect(office).toHaveLength(7);
    const saving = office.filter(action => action.includes('_save_'));
    expect(saving).toHaveLength(3);
    for (const [enter, here] of [[plain, host], [limited, session]] as const) {
      for (const secret of ['.env', 'secrets.csv']) {
        fs.writeFileSync(path.join(here, secret), 'CLE=factice');
        expect((await enter(() => new ViewFileTool().execute({ path: path.join(here, secret) }, { cwd: here }))).success).toBe(false);
      }
      const model = path.join(shared, 'modele.xlsx');
      const cases = office.flatMap(action => [
        [action, { filePath: '.env' }, false], [action, { filePath: 'secrets.csv' }, false],
        // Witnesses: a document of the project, existing or new.
        [action, { filePath: 'a.xlsx' }, true], [action, { filePath: 'neuf.xlsx' }, true],
      ] as Array<[ComputerAction, { filePath: string; saveAsPath?: string }, boolean]>);
      for (const action of saving) {
        cases.push([action, { filePath: 'secrets.csv', saveAsPath: 'copie.csv' }, false], [action, { filePath: model, saveAsPath: 'copie.xlsx' }, true]);
      }
      for (const [action, paths, accepted] of cases) {
        const step = { action, appName: 'notepad', cell: 'A1', confirmDangerous: true, ...paths };
        await act(enter, 'save_macro', { macroName: 'ecriture', steps: [step] });
        for (const [name, input] of [[action, paths], ['macro', { steps: [step] }], ['play_macro', { macroName: 'ecriture' }]] as const) {
          const what = `${name} ${action} ${JSON.stringify(paths)}`;
          const result = await act(enter, name, input);
          expect(result.success, `${what}: ${result.error}`).toBe(accepted);
          expect(seen.map(input => input.filePath), what).toEqual(accepted ? [path.resolve(here, paths.filePath)] : []);
          seen.length = 0;
        }
      }
      // Notepad writes without opening, like create_file: unchanged.
      expect((await act(enter, 'save_app_document', { filePath: 'secrets.csv' })).success).toBe(true);
      seen.length = 0;
    }
  }, matrixTimeout);

  it('opening a file that does not exist creates it: this is a write', async () => {
    for (const enter of [plain, limited]) {
      for (const action of actionsOf('read')) {
        for (const filePath of [path.join(shared, 'absent.xlsx'), '.git/hooks/absent']) {
          expect((await act(enter, action, { filePath })).success, `${action} ${filePath}`).toBe(false);
        }
        expect(seen).toEqual([]);
        expect((await act(enter, action, { filePath: 'absent.xlsx' })).success, action).toBe(true);
        seen.length = 0;
      }
    }
  });
});
