/** Reading an unreadable state file must not destroy what it still contains. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsManager } from '../../src/utils/settings-manager.js';
import {
  readJsonAtomic, readJsonAtomicSync, readJsonLinesAtomic, readJsonLinesAtomicSync, readTextAtomic, readTextAtomicSync,
} from '../../src/utils/atomic-write.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Les réglages d'un projet ne comptent que dans un dossier approuvé.
trustProjectFixtures();

const isRow = (value: unknown): value is { i: number } => typeof (value as { i?: unknown })?.i === 'number';
const rows = (count: number) => Array.from({ length: count }, (_, i) => `${JSON.stringify({ i })}\n`).join('');

describe('unreadable state files', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = makeTmpDir('unreadable-state-');
    file = path.join(dir, 'state.json');
  });
  afterEach(() => removeTestDir(dir));

  describe('user-settings.json', () => {
    const manager = () => new (SettingsManager as unknown as new (o: object) => SettingsManager)({
      userSettingsPath: file, projectSettingsPath: path.join(dir, 'settings.json'),
    });
    const broken = '{ "provider": "ollama", "defaultModel": "x", }';

    it('is not overwritten by a read', () => {
      fs.writeFileSync(file, broken);
      expect(manager().loadUserSettings().defaultModel).toBeTruthy();
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    });

    it('is copied aside before a write replaces it', () => {
      fs.writeFileSync(file, broken);
      manager().updateUserSetting('defaultModel', 'y');
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).defaultModel).toBe('y');
      const copies = fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt.'));
      expect(copies.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))).toEqual([broken]);
    });

    it('project settings are copied aside too', () => {
      const project = path.join(dir, 'settings.json');
      fs.writeFileSync(project, broken);
      manager().updateProjectSetting('model', 'y');
      expect(fs.readdirSync(dir).filter((name) => name.startsWith('settings.json.corrupt.'))).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(project, 'utf8')).model).toBe('y');
    });

    it.each(['.bak', '.tmp.99999999.abcdef'])('survives a read and a write when an older %s exists', (suffix) => {
      for (const [target, load, save] of [
        [file, () => manager().loadUserSettings(), () => manager().updateUserSetting('defaultModel', 'y')],
        [path.join(dir, 'settings.json'), () => manager().loadProjectSettings(), () => manager().updateProjectSetting('model', 'y')],
      ] as const) {
        fs.writeFileSync(target, broken);
        fs.writeFileSync(`${target}${suffix}`, '{"provider":"mistral","model":"old"}');
        expect(load()).toMatchObject({ model: 'old' });
        expect(fs.readFileSync(target, 'utf8')).toBe(broken);
        save();
        const copies = fs.readdirSync(dir).filter((name) => name.startsWith(`${path.basename(target)}.corrupt.`));
        expect(copies.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))).toEqual([broken]);
      }
    });

    it('keeps every copy, even within the same millisecond', () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      try {
        for (const text of [broken, `${broken} `]) {
          fs.writeFileSync(file, text);
          manager().updateUserSetting('defaultModel', 'y');
        }
      } finally {
        now.mockRestore();
      }
      expect(fs.readdirSync(dir).filter((name) => name.startsWith('state.json.corrupt.'))).toHaveLength(2);
    });

    it('is updated in place, without a copy, when it is valid', () => {
      fs.writeFileSync(file, '{ "provider": "ollama", "defaultModel": "x" }');
      manager().updateUserSetting('defaultModel', 'y');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ provider: 'ollama', defaultModel: 'y' });
      expect(fs.readdirSync(dir)).toEqual(['state.json']);
    });
  });

  describe.each([
    ['async', readJsonLinesAtomic], ['sync', readJsonLinesAtomicSync],
  ] as const)('JSONL journal (%s)', (_name, read) => {
    it('keeps its valid lines when the backup holds fewer', async () => {
      fs.writeFileSync(file, `${rows(10)}{"i":`);
      fs.writeFileSync(`${file}.bak`, rows(2));
      expect(await read(file, [], isRow)).toHaveLength(10);
      expect(fs.readFileSync(file, 'utf8')).toBe(`${rows(10)}{"i":`);
    });
    it('still recovers a backup that holds more', async () => {
      fs.writeFileSync(file, `${rows(2)}{"i":`);
      fs.writeFileSync(`${file}.bak`, rows(10));
      expect(await read(file, [], isRow)).toHaveLength(10);
      expect(fs.readFileSync(file, 'utf8')).toBe(rows(10));
    });
  });

  describe.each([
    ['json', () => readJsonAtomic<unknown>(file, null)],
    ['json sync', async () => readJsonAtomicSync<unknown>(file, null)],
    ['jsonl', async () => (await readJsonLinesAtomic(file, [], isRow))[0] ?? null],
    ['jsonl sync', async () => readJsonLinesAtomicSync(file, [], isRow)[0] ?? null],
    ['text', async () => (await readTextAtomic(file, '')) || null],
    ['text sync', async () => readTextAtomicSync(file, '') || null],
  ] as const)('temporary files (%s)', (_name, read) => {
    it('do not bring a deleted file back', async () => {
      fs.writeFileSync(`${file}.tmp.99999999.abcdef`, '{"i":1}\n');
      expect(await read()).toBeNull();
      expect(fs.existsSync(file)).toBe(false);
    });
    it('are left alone while their writer is alive', async () => {
      fs.writeFileSync(file, ' ');
      fs.writeFileSync(`${file}.tmp.${process.pid}.abcdef`, '{"i":1}\n');
      expect(await read()).toBeNull();
    });
    it('of a dead writer still repair an emptied file', async () => {
      const dead = spawnSync(process.execPath, ['-e', '']).pid;
      fs.writeFileSync(file, ' ');
      fs.writeFileSync(`${file}.tmp.${dead}.abcdef`, '{"i":1}\n');
      expect(await read()).not.toBeNull();
    });
    it('a backup placed next to a missing file is still used', async () => {
      fs.writeFileSync(`${file}.bak`, '{"i":1}\n');
      expect(await read()).not.toBeNull();
    });
  });
});
