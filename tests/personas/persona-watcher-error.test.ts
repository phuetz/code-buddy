import { afterEach, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PersonaManager } from '../../src/personas/persona-manager.js';
import { logger } from '../../src/utils/logger.js';

let manager: PersonaManager | undefined;
let directory: string | undefined;

afterEach(async () => {
  manager?.dispose();
  vi.restoreAllMocks();
  if (directory) await fs.remove(directory);
});

it('closes a failed real watcher without losing the active persona or throwing', async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'persona-watch-error-'));
  const watch = vi.spyOn(fs, 'watch');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  manager = new PersonaManager({ customPersonasDir: directory, persistActivePersona: false });
  await manager.ready();
  expect(manager.setActivePersona('minimalist')).toBe(true);
  expect(watch.mock.results[0].type, String(watch.mock.results[0].value)).toBe('return');
  const watcher = watch.mock.results[0].value as fs.FSWatcher;
  const close = vi.spyOn(watcher, 'close');
  const error = Object.assign(new Error('operation not permitted, watch'), { code: 'EPERM' });

  expect(() => watcher.emit('error', error)).not.toThrow();
  expect(close).toHaveBeenCalledOnce();
  expect(manager.getActivePersona()?.id).toBe('minimalist');
  expect(warn).toHaveBeenCalledWith(
    'Persona hot reload stopped after a watcher error',
    { code: 'EPERM', message: error.message },
  );
  manager.dispose();
  expect(close).toHaveBeenCalledOnce();
});

it('does not crash synchronous consumers when persona initialization rejects', async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'persona-init-error-'));
  const occupiedPath = path.join(directory, 'not-a-directory');
  await fs.writeFile(occupiedPath, 'fixture');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  manager = new PersonaManager({ customPersonasDir: occupiedPath, persistActivePersona: false });
  await expect(manager.ready()).rejects.toMatchObject({ code: 'EEXIST' });
  expect(warn).toHaveBeenCalledWith('Persona initialization failed', { code: 'EEXIST' });
  const source = `
    import { PersonaManager } from './src/personas/persona-manager.ts';
    new PersonaManager({ customPersonasDir: ${JSON.stringify(occupiedPath)}, persistActivePersona: false });
    setTimeout(() => console.log('INITIALIZATION_HANDLED'), 100);
  `;
  const child = spawnSync(process.execPath, [
    '--unhandled-rejections=strict', '--import', 'tsx', '--input-type=module', '-e', source,
  ], { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 });
  expect(child.status, child.stderr).toBe(0);
  expect(child.stdout).toContain('INITIALIZATION_HANDLED');
});
