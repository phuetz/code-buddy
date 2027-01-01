import { EventEmitter } from 'node:events';
import { promises as fsPromises, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import path from 'node:path';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { repoScratchRoot } from '../helpers/tmp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as comparison from '../../src/security/path-comparison.js';
import * as paths from '../../src/security/protected-project-paths.js';
import * as scanner from '../../src/security/skill-scanner.js';
import { getSkillRegistry, resetSkillRegistry, SkillRegistry } from '../../src/skills/registry.js';
import { logger } from '../../src/utils/logger.js';
import { requireSkillWatchers } from './watch-health.js';
import { tmpdir as osTmpdirForTests } from 'node:os';
import { realpathSync as fsRealpathForTmp } from 'node:fs';

const registries: SkillRegistry[] = [];
const tempRoots: string[] = [];

const SKILL_CONTENT = `---
name: watcher-survivor
description: Skill loaded after a burst of transient directories
---

# Watcher survivor
`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSkill(registry: SkillRegistry, name: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!registry.get(name) && Date.now() < deadline) {
    await delay(20);
  }
}

function watcherCount(registry: SkillRegistry): number {
  return (registry as unknown as { watchers: Map<string, FSWatcher> }).watchers.size;
}

async function waitForWatcherCount(registry: SkillRegistry, count: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (watcherCount(registry) !== count && Date.now() < deadline) {
    await delay(20);
  }
}

async function waitForSkillRemoval(registry: SkillRegistry, name: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (registry.get(name) && Date.now() < deadline) {
    await delay(20);
  }
}

afterEach(async () => {
  resetSkillRegistry();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const registry of registries.splice(0)) {
    registry.shutdown();
  }
  await delay(20);
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  }
});

function fixture(withManaged: boolean | 'optional' = false, onWatch?: (directory: string) => void, parent = osTmpdirForTests()) {
  const base = fs.realpathSync.native(mkdtempSync(path.join(parent, 'skills-update-')));
  tempRoots.push(base);
  const root = path.join(base, 'workspace');
  const managed = path.join(base, 'managed');
  mkdirSync(root);
  const file = path.join(root, 'demo.skill.md');
  writeFileSync(file, SKILL_CONTENT);
  const watchers = new Map<string, EventEmitter>();
  const registry = new SkillRegistry({
    workspacePath: root, managedPath: withManaged ? managed : '', bundledPath: '', watchEnabled: true,
    agentsManagedPath: withManaged === 'optional' ? path.join(base, 'optional') : '',
    watchFn: ((directory: string, _options: unknown, listener: fs.WatchListener<string>) => {
      onWatch?.(directory);
      const watcher = Object.assign(new EventEmitter(), { close(this: EventEmitter) { this.emit('close'); } });
      watcher.on('event', listener);
      watchers.set(directory, watcher);
      return watcher;
    }) as unknown as typeof fs.watch,
  });
  registries.push(registry);
  return { base, root, managed, file, registry, watchers };
}

const blocked = SKILL_CONTENT + '\neval("test")\n';
const name = 'watcher-survivor';

function linkedPackages() {
  const setup = fixture(true);
  const workspace = path.join(setup.root, 'demo', 'SKILL.md');
  const managed = path.join(setup.managed, 'demo', 'SKILL.md');
  for (const file of [workspace, managed]) mkdirSync(path.dirname(file), { recursive: true });
  renameSync(setup.file, workspace);
  fs.linkSync(workspace, managed);
  return { ...setup, workspace, fallback: managed };
}

describe('SkillRegistry file updates', () => {
  it.each(['sync', 'async'])('returns the active instance on successful %s registration only', async route => {
    const { registry, file } = fixture();
    const register = () => route === 'sync' ? registry.registerSkillFileSync(file) : registry.registerSkillFile(file);
    const first = await register();
    registry.disable(name);
    const loaded = vi.fn();
    registry.on('skill:loaded', loaded);
    expect(await register()).toBe(registry.get(name));
    expect(registry.get(name)?.enabled).toBe(false);
    expect(loaded).not.toHaveBeenCalled();
    writeFileSync(file, SKILL_CONTENT.replace('description:', 'license: demo\ndescription:'));
    const updated = await register();
    expect(updated).not.toBe(first);
    expect(registry.get(name)).toBe(updated);
    expect(loaded).toHaveBeenCalledOnce();
    vi.spyOn(scanner, 'scanFile').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(await register()).not.toBe(updated);
    expect(registry.get(name)).toBe(updated);
  });

  it('updates the winning origin when two workspace roots point to one manifest', async () => {
    const { root, base, file } = fixture();
    const agents = path.join(base, 'agents');
    const registry = new SkillRegistry({
      workspacePath: root, claudeWorkspacePath: root, agentsWorkspacePath: agents,
      managedPath: '', bundledPath: '', watchEnabled: false,
    });
    registries.push(registry);
    await registry.load();
    mkdirSync(agents);
    const lower = path.join(agents, 'lower.skill.md');
    writeFileSync(lower, SKILL_CONTENT);
    const candidate = registry.registerSkillFileSync(lower);
    expect(registry.get(name)?.sourcePath).toBe(file);
    expect(registry.get(name)).not.toBe(candidate);
    expect(await registry.reload(name)).toBe(true);
    registry.registerSkillFileSync(lower);
    expect(registry.get(name)?.sourcePath).toBe(file);
  });

  it('preserves a checked replacement installed synchronously by an unload listener', async () => {
    const { registry, file } = fixture();
    await registry.load();
    const repaired = SKILL_CONTENT.replace(name, 'repaired');
    const listener = vi.fn(() => {
      writeFileSync(file, repaired);
      registry.registerSkillFileSync(file);
    });
    registry.once('skill:unloaded', listener);
    writeFileSync(file, blocked);
    expect(await registry.reload(name)).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    expect(registry.get(name)).toBeUndefined();
    expect(registry.get('repaired')?.sourcePath).toBe(file);
  });

  it('keeps the priority and fallback of linked packages without spurious events', async () => {
    const { registry, workspace, fallback, base } = linkedPackages();
    const unloaded = vi.fn();
    registry.on('skill:unloaded', unloaded);
    await registry.load();
    const loaded = vi.fn();
    registry.on('skill:loaded', loaded);
    const loser = await registry.registerSkillFile(fallback, 'managed');
    expect(registry.get(name)?.sourcePath).toBe(workspace);
    expect(registry.get(name)).not.toBe(loser);
    registry['rescanWatchedTiersSync']();
    expect(unloaded).not.toHaveBeenCalled();
    expect(loaded).not.toHaveBeenCalled();
    renameSync(workspace, path.join(base, 'removed'));
    expect(registry.unload(name)).toBe(true);
    expect(registry.get(name)?.sourcePath).toBe(fallback);
  });

  it('keeps the original linked fallback even without any subsequent registration', async () => {
    const { registry, workspace, fallback, base } = linkedPackages();
    await registry.load();
    renameSync(workspace, path.join(base, 'removed'));
    registry.unload(name);
    expect(registry.get(name)?.sourcePath).toBe(fallback);
  });

  it.each(['script', 'manifest', 'both', 'combined score'])('scopes a linked package refusal to the %s', async kind => {
    const { registry, workspace, fallback } = linkedPackages();
    const references = path.join(path.dirname(workspace), 'notes.md');
    if (kind === 'combined score') writeFileSync(workspace, SKILL_CONTENT + 'Use axios.\n'.repeat(3));
    await registry.load();
    expect(registry.get(name)?.sourcePath).toBe(workspace);
    if (kind === 'combined score') writeFileSync(references, 'Use axios.');
    if (kind === 'script' || kind === 'both') writeFileSync(path.join(path.dirname(workspace), 'extra.js'), 'eval("test")');
    if (kind === 'manifest' || kind === 'both') writeFileSync(workspace, blocked);
    expect(await registry.reload(name)).toBe(false);
    if (kind === 'script' || kind === 'combined score') expect(registry.get(name)?.sourcePath).toBe(fallback);
    else expect(registry.get(name)).toBeUndefined();
  });

  it.each(['scanSkillFirewall', 'scanFile'] as const)('revokes all links when the manifest fails and %s is busy', async scan => {
    const { registry, workspace } = linkedPackages();
    await registry.load();
    writeFileSync(workspace, blocked);
    vi.spyOn(scanner, scan).mockImplementationOnce(() => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    });
    expect(await registry.reload(name)).toBe(false);
    expect(registry.get(name)).toBeUndefined();
  });

  it('cannot restore a refused manifest via a separately registered link in the same directory', async () => {
    const { registry, file, root } = fixture();
    const link = path.join(root, 'second.skill.md');
    fs.linkSync(file, link);
    registry.registerSkillFileSync(file);
    await registry.registerSkillFile(link);
    writeFileSync(file, blocked);
    const refused = registry.registerSkillFileSync(file);
    expect(registry.get(name)).not.toBe(refused);
    expect(registry.get(name)).toBeUndefined();
  });

  it('checks the current inode before revoking a previous hard link', async () => {
    const { registry, workspace, fallback, base } = linkedPackages();
    const active = registry.registerSkillFileSync(workspace);
    renameSync(workspace, path.join(base, 'detached'));
    writeFileSync(workspace, SKILL_CONTENT);
    writeFileSync(fallback, blocked);
    await registry.registerSkillFile(fallback, 'managed');
    expect(registry.get(name)).toBe(active);
  });

  it.each([1, 3, 4])('applies the normal verdict to %i low findings alongside a temporary failure', async count => {
    const { root, file, registry } = fixture();
    const child = path.join(root, 'demo');
    const locked = path.join(child, 'references');
    mkdirSync(locked, { recursive: true });
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    const before = registry.registerSkillFileSync(manifest);
    writeFileSync(manifest, SKILL_CONTENT + 'Use axios for retries.\n'.repeat(count));
    const read = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((p, opts) => {
      if (p === locked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return read(p, opts);
    });
    const errors = vi.fn();
    registry.on('skill:error', errors);
    expect(await registry.reload(name)).toBe(false);
    if (count === 4) expect(registry.get(name)).toBeUndefined();
    else {
      expect(registry.get(name)).toBe(before);
      expect(errors).toHaveBeenCalledWith(manifest, expect.objectContaining({ message: expect.stringContaining('EBUSY') }));
    }
  });

  it.each(['manifest', 'script'])('keeps the refusal of a %s beside an unreadable directory', async kind => {
    const { root, file, registry } = fixture();
    const child = path.join(root, 'child');
    const locked = path.join(child, 'locked');
    mkdirSync(locked, { recursive: true });
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    registry.registerSkillFileSync(manifest);
    expect(registry.get(name)).toBeDefined();
    if (kind === 'manifest') writeFileSync(manifest, blocked);
    else writeFileSync(path.join(child, 'extra.js'), 'eval("test")');
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir, options) => {
      if (dir === locked) throw Object.assign(new Error('locked'), { code: 'EACCES' });
      return readdir(dir, options);
    });
    syncBuiltinESMExports();
    expect(await registry.reload(name)).toBe(false);
    expect(registry.get(name)).toBeUndefined();
    const { findings } = scanner.scanSkillFirewall(child);
    expect(findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ pattern: 'eval' }),
      expect.objectContaining({ file: locked, pattern: 'special-file-not-read', readErrorCode: 'EACCES' }),
    ]));
  });

  it('reports a persistent EPERM on the directory metadata as an unread finding', () => {
    const { root } = fixture();
    const locked = path.join(root, 'locked');
    mkdirSync(locked);
    const lstat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation((p, options) => {
      if (p === locked) throw Object.assign(new Error('locked'), { code: 'EPERM' });
      return lstat(p, options);
    });
    syncBuiltinESMExports();
    expect(scanner.scanSkillFirewall(root).findings).toContainEqual(
      expect.objectContaining({ file: locked, pattern: 'special-file-not-read', readErrorCode: 'EPERM' }),
    );
  });

  it.each(['scanSkillFirewall', 'scanFile'] as const)('honours the other refusal if %s throws', async scan => {
    const { file, registry } = fixture();
    await registry.load();
    writeFileSync(file, blocked);
    vi.spyOn(scanner, scan).mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(await registry.reload(name)).toBe(false);
    expect(registry.get(name)).toBeUndefined();
  });

  it.each(['load', 'rescan', 'refresh'])('reads only the real spelling on %s with zero inodes', async route => {
    const { root, file, registry, watchers } = fixture();
    const child = path.join(root, 'child');
    const actual = path.join(child, 'skill.md');
    const alias = path.join(child, 'SKILL.md');
    if (route !== 'load') {
      renameSync(file, path.join(root, 'pending'));
      await registry.load();
    }
    mkdirSync(child);
    renameSync(route === 'load' ? file : path.join(root, 'pending'), actual);
    const exists = fs.existsSync;
    const lstat = fs.lstatSync;
    const read = fsPromises.readFile;
    const readSync = fs.readFileSync;
    vi.spyOn(fs, 'existsSync').mockImplementation(p => p === alias || exists(p));
    vi.spyOn(fs, 'lstatSync').mockImplementation((p, options) => {
      const info = lstat(p === alias ? actual : p, options);
      if (p === actual || p === alias) {
        if (!info) throw new Error('Missing fixture stat');
        Object.assign(info, { ino: options?.bigint ? 0n : 0 });
      }
      return info;
    });
    const reads = vi.spyOn(fsPromises, 'readFile').mockImplementation((p, opts) => read(p === alias ? actual : p, opts));
    const syncReads = vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => readSync(p === alias ? actual : p, opts));
    syncBuiltinESMExports();
    const errors = vi.fn();
    const loaded = vi.fn();
    registry.on('skill:loaded', loaded);
    if (route === 'rescan') watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    registry.on('skill:error', errors);
    if (route === 'load') await registry.load();
    if (route === 'refresh') watchers.get(root)!.emit('event', 'rename', 'child');
    await Promise.allSettled(reads.mock.results.map(call => call.value));
    await delay(0);
    expect(registry.get(name)?.sourcePath).toBe(actual);
    expect(errors).not.toHaveBeenCalled();
    const paths = [...reads.mock.calls, ...syncReads.mock.calls].map(([p]) => p);
    expect(paths.filter(p => p === actual || p === alias)).toEqual([actual]);
    expect(loaded).toHaveBeenCalledOnce();
    expect(registry.unload(name)).toBe(true);
    expect(registry.get(name)).toBeUndefined();
  });

  it.each(['unload', 'refusal'])('never promotes a hard link after %s', async action => {
    const { root, file, registry } = fixture();
    const alias = path.join(root, 'alias.skill.md');
    fs.linkSync(file, alias);
    const loaded = vi.fn();
    registry.on('skill:loaded', loaded);
    await registry.load();
    expect(registry.get(name)).toBeDefined();
    if (action === 'unload') expect(registry.unload(name)).toBe(true);
    else {
      writeFileSync(alias, blocked);
      expect(await registry.reload(name)).toBe(false);
    }
    expect(registry.get(name)).toBeUndefined();
    expect(loaded).toHaveBeenCalledOnce();
  });

  it.each(['reload', 'registerSkillFile', 'registerSkillFileSync', 'change', 'rescan'])(
    'releases the old name to the lower tier on a healthy rename via %s', async route => {
      const { root, managed, file, registry, watchers } = fixture(true);
      mkdirSync(managed);
      const fallback = path.join(managed, 'fallback.skill.md');
      writeFileSync(fallback, SKILL_CONTENT);
      await registry.load();
      expect(registry.get(name)?.sourcePath).toBe(file);
      writeFileSync(file, SKILL_CONTENT.replace(name, 'fresh'));
      if (route === 'reload') await registry.reload(name);
      if (route === 'registerSkillFile') await registry.registerSkillFile(file);
      if (route === 'registerSkillFileSync') registry.registerSkillFileSync(file);
      if (route === 'change') {
        watchers.get(root)!.emit('event', 'change', path.basename(file));
        await waitForSkill(registry, 'fresh');
      }
      if (route === 'rescan') watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
      expect(registry.get('fresh')?.sourcePath).toBe(file);
      expect(registry.get(name)?.sourcePath).toBe(fallback);
    },
  );

  it('keeps and reports a locked file on rename until the next successful read', async () => {
    const { registry, root, watchers, file } = fixture();
    await registry.load();
    const before = registry.get(name);
    const errors = vi.fn();
    const unloaded = vi.fn();
    registry.on('skill:error', errors);
    registry.on('skill:unloaded', unloaded);
    const error = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(error);
    watchers.get(root)!.emit('event', 'rename', path.basename(file));
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(file, error));
    expect(unloaded).not.toHaveBeenCalled();
    expect(registry.get(name)).toBe(before);
  });

  it.each(['reload', 'change', 'rename', 'registerSkillFileSync', 'registerSkillFile', 'rescan'])(
    'evicts only the rejected file on %s and restores the lower tier', async route => {
      const { root, managed, file, registry, watchers } = fixture(true);
      mkdirSync(managed);
      const fallback = path.join(managed, 'fallback.skill.md');
      writeFileSync(fallback, SKILL_CONTENT);
      await registry.load();
      expect(registry.get(name)?.sourcePath).toBe(file);
      const errors = vi.fn();
      registry.on('skill:error', errors);
      writeFileSync(file, blocked);
      if (route === 'reload') expect(await registry.reload(name)).toBe(false);
      if (route === 'change' || route === 'rename') {
        watchers.get(root)!.emit('event', route, path.basename(file));
        await vi.waitFor(() => expect(errors).toHaveBeenCalled());
      }
      if (route === 'registerSkillFileSync') registry.registerSkillFileSync(file);
      if (route === 'registerSkillFile') await registry.registerSkillFile(file);
      if (route === 'rescan') {
        watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
        const resume = registry.pauseWatching();
        try { expect(registry.get(name)?.sourcePath).toBe(fallback); }
        finally { resume(); }
      }
      expect(errors).toHaveBeenCalledWith(file, expect.objectContaining({
        message: expect.stringContaining('blocked by security scanner'),
      }));
      expect(registry.get(name)?.sourcePath).toBe(fallback);
      expect(registry.unload(name)).toBe(true);
      expect(registry.get(name)).toBeUndefined();
    },
  );

  it('removes a refused hidden candidate even if its declared name changed', async () => {
    const { managed, file, registry } = fixture(true);
    mkdirSync(managed);
    const hidden = path.join(managed, 'other.skill.md');
    writeFileSync(hidden, SKILL_CONTENT);
    await registry.load();
    writeFileSync(hidden, blocked.replace(name, 'changed'));
    registry.registerSkillFileSync(hidden, 'managed');
    expect(registry.get(name)?.sourcePath).toBe(file);
    expect(registry.unload(name)).toBe(true);
    expect(registry.get(name)).toBeUndefined();
    expect(registry.get('changed')).toBeUndefined();
  });

  it('evicts the active manifest when a package script is refused', async () => {
    const { root, file, registry } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    registry.registerSkillFileSync(manifest);
    expect(registry.get(name)?.sourcePath).toBe(manifest);
    writeFileSync(path.join(child, 'extra.js'), 'eval("test")');
    expect(await registry.reload(name)).toBe(false);
    expect(registry.get(name)).toBeUndefined();
  });

  it.each(['EPERM', 'EBUSY'])('reports %s on reload and keeps the previous text', async code => {
    const { registry } = fixture();
    await registry.load();
    const before = registry.get(name);
    expect(before).toBeDefined();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    const error = Object.assign(new Error(code), { code });
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(error);
    expect(await registry.reload(name)).toBe(false);
    expect(errors).toHaveBeenCalledWith(name, error);
    expect(registry.get(name)).toBe(before);
  });

  it.each(['', 'Use axios for retries.'])('refuses a busy scan without revoking previous text (%s)', async text => {
    const { registry, file } = fixture();
    writeFileSync(file, SKILL_CONTENT + text);
    await registry.load();
    const before = registry.get(name);
    expect(before).toBeDefined();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => { throw busy; });
    expect(await registry.reload(name)).toBe(false);
    expect(errors).toHaveBeenCalledWith(file, expect.objectContaining({ message: expect.stringContaining('EBUSY') }));
    expect(registry.get(name)).toBe(before);
  });

  it.each(['', '---\nname: unfinished', '---\nname: [\n---\n'])(
    'keeps the previous version while the header is incomplete (%j)', async text => {
      const { file, registry } = fixture();
      await registry.load();
      const before = registry.get(name);
      expect(before).toBeDefined();
      writeFileSync(file, text);
      expect(await registry.reload(name)).toBe(false);
      expect(registry.get(name)).toBe(before);
    },
  );

  it.each(['CRLF', 'large', 'lowercase', ...(canCreateSymlink() ? ['link'] : [])])('accepts a healthy %s manifest', async kind => {
    const { root, file, registry } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    const manifest = path.join(child, kind === 'lowercase' ? 'skill.md' : 'SKILL.md');
    const text = kind === 'large' ? SKILL_CONTENT + 'plain text '.repeat(24000) + '\nlast line'
      : kind === 'CRLF' ? SKILL_CONTENT.replaceAll('\n', '\r\n') : SKILL_CONTENT;
    if (kind === 'link') fs.symlinkSync(file, manifest, 'file');
    else writeFileSync(manifest, text);
    await registry.registerSkillFile(manifest);
    expect(registry.get(name)?.sourcePath).toBe(manifest);
    expect(registry.get(name)?.content.rawMarkdown).toContain(kind === 'large' ? 'last line' : 'Watcher survivor');
    expect(await registry.reload(name)).toBe(true);
  });
});

function holdRead() {
  const started = Promise.withResolvers<void>();
  const read = Promise.withResolvers<string>();
  vi.spyOn(fsPromises, 'readFile').mockImplementationOnce(() => {
    started.resolve();
    return read.promise;
  });
  return { started: started.promise, resolve: read.resolve, reject: read.reject };
}

describe('SkillRegistry watch recovery', () => {
  it.each([false, true])('cancels a pending load on shutdown (event during load: %s)', async changed => {
    const { registry, watchers, root, file, base } = fixture();
    const published = vi.fn();
    const loaded = vi.fn();
    registry.on('registry:reloaded', published);
    registry.on('skill:loaded', loaded);
    const read = vi.spyOn(fsPromises, 'readFile').mockImplementationOnce(async () => {
      if (changed) watchers.get(root)!.emit('event', 'change', path.basename(file));
      registry.shutdown();
      return SKILL_CONTENT;
    });
    await expect(registry.load()).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).toHaveBeenCalledOnce();
    expect.soft(registry.getWatchHealth()).toEqual({ watcherCount: 0, degraded: false, reason: null });
    expect.soft(registry.list()).toEqual([]);
    expect.soft(loaded).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();

    await registry.load();
    expect(registry.get(name)?.sourcePath).toBe(file);
    renameSync(root, path.join(base, 'gone'));
    watchers.get(root)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(registry.get(name)).toBeUndefined();
  });

  it('stops the final reconciliation if a skill listener shuts the registry down', async () => {
    const { registry, root, file, watchers } = fixture();
    const published = vi.fn();
    registry.on('registry:reloaded', published);
    registry.once('skill:loaded', () => {
      // Both files will be read during reconciliation, in either order.
      writeFileSync(file, SKILL_CONTENT + 'updated');
      writeFileSync(path.join(root, 'other.skill.md'), SKILL_CONTENT.replace(name, 'other'));
      watchers.get(root)!.emit('event', 'change', path.basename(file));
      registry.once('skill:loaded', () => registry.shutdown());
    });
    await expect(registry.load()).rejects.toMatchObject({ name: 'AbortError' });
    expect(registry.list()).toEqual([]);
    expect(registry.getWatchHealth().watcherCount).toBe(0);
    expect(published).not.toHaveBeenCalled();
  });

  it('stops installing child watchers if an error listener shuts the registry down', async () => {
    const { root, registry } = fixture(false, directory => {
      if (directory !== root) throw Object.assign(new Error('quota'), { code: 'EMFILE' });
    });
    mkdirSync(path.join(root, 'one'));
    mkdirSync(path.join(root, 'two'));
    const errors = vi.fn(() => registry.shutdown());
    registry.on('skill:error', errors);
    await expect(registry.load()).rejects.toMatchObject({ name: 'AbortError' });
    expect(errors).toHaveBeenCalledOnce();
    expect(registry.getWatchHealth()).toEqual({ watcherCount: 0, degraded: false, reason: null });
    expect(registry.list()).toEqual([]);
  });

  it.each(['load', 'reloadAll'] as const)('only publishes the newer %s during a pending read', async action => {
    const { registry, root, watchers, file } = fixture();
    const published = vi.fn();
    const errors = vi.fn();
    registry.on('registry:reloaded', published);
    registry.on('skill:error', errors);
    const first = holdRead();
    const next = holdRead();
    const seen = vi.fn();
    const older = registry.load().then(() => seen(registry.get(name)?.sourcePath, registry.list().length));
    await first.started;
    const previous = watchers.get(root)!;
    const newer = registry[action]();
    await next.started;
    previous.emit('error', Object.assign(new Error('old watcher'), { code: 'EPERM' }));
    if (action === 'load') first.resolve(SKILL_CONTENT.replace(name, 'obsolete'));
    else first.reject(Object.assign(new Error('old read'), { code: 'EBUSY' }));
    // All continuations of the released read run while the replacement is still blocked.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(seen).not.toHaveBeenCalled();
    next.resolve(SKILL_CONTENT);
    await Promise.all([older, newer]);
    expect(seen).toHaveBeenCalledWith(file, 1);
    expect(published).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
    expect(registry.getWatchHealth()).toEqual({ watcherCount: 1, degraded: false, reason: null });
  });

  it('joins a load started by an earlier continuation of the previous load', async () => {
    const { registry, file } = fixture();
    const first = registry.load();
    const next = first.then(() => {
      writeFileSync(file, SKILL_CONTENT + 'second pass');
      return registry.reloadAll();
    });
    const joined = registry.waitForCurrentLoad().then(() => registry.get(name)?.content.rawMarkdown);
    const [result] = await Promise.allSettled([joined, next]);
    await next;
    expect(result).toEqual({ status: 'fulfilled', value: expect.stringContaining('second pass') });
  });

  it.each([true, false])('finishes the replacement despite a burst of loads (cache: %s)', async cacheEnabled => {
    const { root, file } = fixture();
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false, cacheEnabled,
    });
    registries.push(registry);
    const first = holdRead();
    const next = holdRead();
    const reads = vi.spyOn(fsPromises, 'readdir');
    const published = vi.fn();
    registry.on('registry:reloaded', published);
    const initial = registry.load();
    await first.started;
    const replacement = registry.load();
    await next.started;
    const burst = Array.from({ length: 32 }, () => registry.load());
    first.resolve(SKILL_CONTENT.replace(name, 'obsolete'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(published).not.toHaveBeenCalled();
    next.resolve(SKILL_CONTENT);
    await Promise.all([initial, replacement, ...burst]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(published).toHaveBeenCalledOnce();
    expect(registry.get(name)?.sourcePath).toBe(file);
    expect(registry.get('obsolete')).toBeUndefined();

    writeFileSync(file, SKILL_CONTENT + 'fresh');
    await registry.reloadAll();
    expect(registry.get(name)?.content.rawMarkdown).toContain('fresh');
  });

  it.each(['skill:loaded', 'registry:reloaded'] as const)(
    'reads an uncached change requested from %s after a replacement', async event => {
      const { root, file } = fixture();
      const registry = new SkillRegistry({
        workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false, cacheEnabled: false,
      });
      registries.push(registry);
      const old = holdRead();
      const first = registry.load();
      await old.started;
      const nested: Promise<void>[] = [];
      registry.once(event, () => {
        writeFileSync(file, SKILL_CONTENT + 'fresh after overlap');
        for (let i = 0; i < 32; i++) nested.push(registry.load());
      });
      const replacement = registry.load();
      old.resolve(SKILL_CONTENT);
      await Promise.all([first, replacement]);
      expect(nested).toHaveLength(32);
      await Promise.all(nested);
      expect(registry.get(name)?.content.rawMarkdown).toContain('fresh after overlap');
    },
  );

  it.each(['missing', 'refused', 'shutdown', 'recursive'])(
    'does not serve the old uncached file after %s in the final refresh', async outcome => {
      const { root, file, base } = fixture();
      const registry = new SkillRegistry({
        workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false, cacheEnabled: false,
      });
      registries.push(registry);
      const nested: Promise<void>[] = [];
      registry.once('registry:reloaded', () => {
        if (outcome === 'missing') renameSync(file, path.join(base, 'moved'));
        if (outcome === 'refused') writeFileSync(file, blocked);
        if (outcome === 'shutdown') registry.once('skill:loaded', () => registry.shutdown());
        if (outcome === 'recursive') registry.once('skill:loaded', () => {
          writeFileSync(file, blocked);
          nested.push(registry.load());
        });
        nested.push(registry.load());
      });
      const calls = [registry.load(), registry.load()];
      await Promise.allSettled(calls);
      expect(nested).toHaveLength(outcome === 'recursive' ? 2 : 1);
      const results = await Promise.allSettled([...calls, ...nested]);
      for (const result of results) {
        if (outcome === 'shutdown') expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
        else if (outcome === 'recursive') expect(result).toMatchObject({
          status: 'rejected', reason: { message: expect.stringContaining('recursive') },
        });
        else expect(result.status).toBe('fulfilled');
      }
      expect(registry.get(name)).toBeUndefined();
    },
  );

  it('shares the final directory failure across three overlapping loads', async () => {
    const { registry } = fixture();
    const first = holdRead();
    const second = holdRead();
    const a = registry.reloadAll();
    await first.started;
    const b = registry.load();
    await second.started;
    const failure = new Error('latest directory read');
    vi.spyOn(fsPromises, 'readdir').mockRejectedValueOnce(failure);
    const results = Promise.allSettled([a, b, registry.reloadAll()]);
    first.resolve(SKILL_CONTENT);
    second.resolve(SKILL_CONTENT);
    expect(await results).toEqual(Array(3).fill({ status: 'rejected', reason: failure }));
    expect(registry.getWatchHealth().watcherCount).toBe(0);
    await registry.load();
    expect(registry.get(name)).toBeDefined();
  });

  it('rejects all callers on shutdown even before either read returns', async () => {
    const { registry } = fixture();
    const first = holdRead();
    const second = holdRead();
    const a = registry.load();
    await first.started;
    const b = registry.reloadAll();
    await second.started;
    const settled = vi.fn();
    const results = Promise.allSettled([a, b]).then(settled);
    registry.shutdown();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(settled).toHaveBeenCalledWith(Array(2).fill({
      status: 'rejected', reason: expect.objectContaining({ name: 'AbortError' }),
    }));
    first.resolve(SKILL_CONTENT);
    second.resolve(SKILL_CONTENT);
    await results;
    expect(registry.list()).toEqual([]);
  });

  it.each([
    ['skill:loaded', 'load', false],
    ['registry:reloaded', 'reloadAll', false],
    ['registry:reloaded', 'load', false],
    ['registry:reloaded', 'load', true],
  ] as const)('waits for a reentrant %s → %s (cache: %s)', async (event, action, cacheEnabled) => {
    const { root, file } = fixture();
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false, cacheEnabled,
    });
    registries.push(registry);
    const settled = vi.fn();
    const reads = vi.spyOn(fsPromises, 'readdir');
    const second = Promise.withResolvers<ReturnType<typeof holdRead>>();
    const nested: Promise<void>[] = [];
    registry.once(event, () => {
      const read = holdRead();
      nested.push(registry[action]().then(settled));
      if (cacheEnabled) {
        // A cache hit must still wait for the refresh requested by a later listener.
        expect(registry.get(name)?.sourcePath).toBe(file);
        nested.push(registry.reloadAll().then(settled));
      }
      second.resolve(read);
    });
    const initial = registry.load().then(settled);
    const read = await second.promise;
    await read.started;
    const concurrent = registry.load().then(settled);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(settled).not.toHaveBeenCalled();
    read.resolve(SKILL_CONTENT);
    await Promise.all([initial, concurrent, ...nested]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(registry.get(name)?.sourcePath).toBe(file);
    writeFileSync(file, SKILL_CONTENT + 'fresh');
    await registry.load();
    expect(registry.get(name)?.content.rawMarkdown.includes('fresh')).toBe(!cacheEnabled);
  });

  it('keeps the new watchers when a superseded directory read fails', async () => {
    const { registry } = fixture();
    const old = Promise.withResolvers<never>();
    const started = Promise.withResolvers<void>();
    vi.spyOn(fsPromises, 'readdir').mockImplementationOnce(() => {
      started.resolve();
      return old.promise;
    });
    const first = registry.load();
    await started.promise;
    const next = registry.reloadAll();
    old.reject(new Error('old directory read'));
    expect(await Promise.allSettled([first, next])).toMatchObject([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    expect(registry.getWatchHealth().watcherCount).toBe(1);
    expect(registry.get(name)).toBeDefined();
  });

  it('resolves two concurrent cron skill jobs from the same complete registry', async () => {
    const { CronAgentBridge } = await import('../../src/daemon/cron-agent-bridge.js');
    const { root } = fixture();
    getSkillRegistry({ workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false });
    const bridge = new CronAgentBridge({ apiKey: '', maxToolRounds: 1, jobTimeoutMs: 10000 });
    const run = (id: string) => bridge.executeJob({
      id, name: id, type: 'every', schedule: { every: 60000 }, task: { type: 'skill', skill: name },
      status: 'active', createdAt: new Date(), runCount: 0, errorCount: 0, enabled: true,
    });
    const first = holdRead();
    const next = holdRead();
    const a = run('a');
    await first.started;
    const b = run('b');
    const results = Promise.allSettled([a, b]);
    await next.started;
    first.resolve(SKILL_CONTENT);
    await new Promise<void>(resolve => setImmediate(resolve));
    next.resolve(SKILL_CONTENT);
    expect(await results).toMatchObject([
      { status: 'fulfilled', value: { success: true } },
      { status: 'fulfilled', value: { success: true } },
    ]);
  });

  it.each(['manifest', 'package', 'missing', 'outside'])(
    'does not import a disk skill as unchecked legacy data (%s)', async kind => {
      const { initializeAllSkills } = await import('../../src/skills/index.js');
      const { getSkillManager, resetSkillManager } = await import('../../src/skills/skill-manager.js');
      const { base } = fixture();
      const workspace = path.join(base, '.codebuddy', 'skills');
      const child = path.join(workspace, 'demo');
      const file = path.join(child, 'SKILL.md');
      mkdirSync(child, { recursive: true });
      const text = SKILL_CONTENT.replace('description:', 'triggers: [demo]\ndescription:');
      writeFileSync(file, text);
      const registry = getSkillRegistry({
        workspacePath: kind === 'outside' ? '' : workspace, managedPath: '', bundledPath: '', watchEnabled: false,
      });
      const manager = getSkillManager(base);
      try {
        manager.registerSkill({ name: 'memory', description: 'Local', triggers: [], systemPrompt: 'OK' });
        await manager.initialize();
        expect(manager.activateSkill(name)?.name).toBe(name);
        if (kind === 'manifest') writeFileSync(file, text + '\neval("test")');
        if (kind === 'package') writeFileSync(path.join(child, 'extra.js'), 'eval("test")');
        if (kind === 'missing') renameSync(file, path.join(base, 'moved'));
        await initializeAllSkills(base);
        expect.soft(registry.get(name)).toBeUndefined();
        expect(registry.get('memory')?.sourcePath).toBe('legacy://memory');
        if (kind !== 'outside') {
          expect(manager.getSkill(name)).toBeNull();
          expect(manager.getActiveSkill()).toBeNull();
        } else {
          expect(manager.getSkill(name)?.triggers).toEqual(['demo']);
          expect(manager.getActiveSkill()).toBe(manager.getSkill(name));
        }
      } finally {
        resetSkillManager();
      }
    },
  );

  it.each(['registry', 'manager', 'legacy'])('does not inject legacy skills after shutdown during %s initialization', async phase => {
    const { initializeAllSkills } = await import('../../src/skills/index.js');
    const { getSkillManager, resetSkillManager } = await import('../../src/skills/skill-manager.js');
    const { root, base } = fixture();
    const registry = getSkillRegistry({ workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false });
    const register = vi.spyOn(registry, 'registerLegacySkill');
    const manager = getSkillManager(base);
    if (phase === 'registry') registry.once('skill:loaded', () => resetSkillRegistry());
    else if (phase === 'manager') manager.once('skills:initialized', () => registry.shutdown());
    else registry.on('skill:loaded', skill => {
      if (skill.sourcePath.startsWith('legacy://')) registry.shutdown();
    });
    try {
      await expect(initializeAllSkills(base)).rejects.toMatchObject({ name: 'AbortError' });
      expect(register).toHaveBeenCalledTimes(phase === 'legacy' ? 1 : 0);
      expect(registry.list()).toEqual([]);
    } finally {
      resetSkillManager();
    }
  });

  it('rejects concurrent initialization if shutdown interrupts the final unified view', async () => {
    const { initializeAllSkills } = await import('../../src/skills/index.js');
    const { resetSkillManager } = await import('../../src/skills/skill-manager.js');
    const { root, base } = fixture();
    const registry = getSkillRegistry({ workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false });
    const unified = registry.getAllUnified.bind(registry);
    const view = vi.spyOn(registry, 'getAllUnified').mockImplementationOnce(() => {
      const result = unified();
      registry.shutdown();
      return result;
    });
    const first = holdRead();
    const second = holdRead();
    const reads = vi.spyOn(fsPromises, 'readdir');
    try {
      const loading = registry.load();
      await first.started;
      const refresh = registry.reloadAll();
      await second.started;
      const initialization = initializeAllSkills(base);
      first.resolve(SKILL_CONTENT);
      second.resolve(SKILL_CONTENT);
      await expect(initialization).rejects.toMatchObject({ name: 'AbortError' });
      await Promise.all([loading, refresh]);
      expect(view).toHaveBeenCalledOnce();
      expect(view.mock.results[0]?.value.length).toBeGreaterThan(1);
      expect(registry.list()).toEqual([]);
      expect(reads.mock.calls.filter(([dir]) => dir === root)).toHaveLength(2);
    } finally {
      resetSkillManager();
    }
  });

  it('stops refreshing a new child when its watch error shuts the registry down', async () => {
    const { registry, root, watchers } = fixture(false, directory => {
      if (directory !== root) throw Object.assign(new Error('quota'), { code: 'EMFILE' });
    });
    await registry.load();
    const child = path.join(root, 'one');
    mkdirSync(child);
    writeFileSync(path.join(child, 'SKILL.md'), SKILL_CONTENT);
    registry.once('skill:error', () => registry.shutdown());
    const change = vi.spyOn(registry, 'registerSkillFile');
    watchers.get(root)!.emit('event', 'rename', 'one');
    await Promise.all(change.mock.results.map(result => result.value));
    expect.soft(change).not.toHaveBeenCalled();
    expect(registry.list()).toEqual([]);
    expect(registry.getWatchHealth().watcherCount).toBe(0);
  });

  it.each(['change', 'reload'] as const)('discards a pending %s on shutdown', async route => {
    for (const fails of [false, true]) {
      const { registry, root, file, watchers } = fixture();
      await registry.load();
      const notified = vi.fn();
      registry.on('skill:loaded', notified);
      registry.on('skill:error', notified);
      const read = holdRead();
      const change = vi.spyOn(registry, 'registerSkillFile');
      if (route === 'change') watchers.get(root)!.emit('event', 'change', path.basename(file));
      const pending = route === 'reload' ? registry.reload(name) : undefined;
      await read.started;
      registry.shutdown();
      if (fails) read.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      else read.resolve(SKILL_CONTENT);
      if (pending) expect.soft(await pending).toBe(false);
      else {
        expect(change).toHaveBeenCalledOnce();
        await expect(change.mock.results[0]!.value).rejects.toMatchObject(
          fails ? { code: 'EBUSY' } : { name: 'AbortError' },
        );
      }
      expect.soft(registry.getWatchHealth()).toEqual({ watcherCount: 0, degraded: false, reason: null });
      expect.soft(registry.list()).toEqual([]);
      expect.soft(notified).not.toHaveBeenCalled();
    }
  });

  it.each(['change', 'reload', 'registerSkillFile'] as const)(
    'discards a pending %s during a concurrent reloadAll and load', async route => {
      const { registry, root, file, watchers } = fixture();
      await registry.load();
      const stale = holdRead();
      const change = vi.spyOn(registry, 'registerSkillFile');
      if (route === 'change') watchers.get(root)!.emit('event', 'change', path.basename(file));
      const pending = route === 'reload' ? registry.reload(name)
        : route === 'change' ? change.mock.results[0]!.value : registry.registerSkillFile(file);
      await stale.started;
      const reads = vi.spyOn(fsPromises, 'readdir');
      const refresh = registry.reloadAll();
      const first = holdRead();
      await first.started;
      const replacement = holdRead();
      const newer = registry.load();
      await replacement.started;
      const joined = registry.load();
      first.resolve(SKILL_CONTENT);
      replacement.resolve(SKILL_CONTENT);
      await Promise.all([refresh, newer, joined]);
      const active = registry.get(name);
      const notified = vi.fn();
      registry.on('skill:loaded', notified);
      registry.on('skill:error', notified);
      stale.resolve(SKILL_CONTENT.replace(name, 'obsolete'));
      if (route === 'reload') expect(await pending).toBe(false);
      else await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(active?.sourcePath).toBe(file);
      expect(registry.get(name)).toBe(active);
      expect(registry.get('obsolete')).toBeUndefined();
      expect(notified).not.toHaveBeenCalled();
      expect(registry.getWatchHealth().degraded).toBe(false);
      expect(reads).toHaveBeenCalledTimes(2);
    },
  );

  it('loads and watches an earlier root created while reading a later tier', async () => {
    const { registry, managed, watchers, file } = fixture(true);
    const child = path.join(managed, 'late');
    const manifest = path.join(child, 'SKILL.md');
    registry.once('skill:loaded', () => {
      mkdirSync(child, { recursive: true });
      writeFileSync(manifest, SKILL_CONTENT.replace(name, 'late'));
      writeFileSync(path.join(managed, 'blocked.skill.md'), blocked.replace(name, 'blocked'));
    });
    await registry.load();
    expect.soft(watchers.has(managed)).toBe(true);
    expect.soft(watchers.has(child)).toBe(true);
    expect(registry.get('late')?.sourcePath).toBe(manifest);
    expect(registry.get(name)?.sourcePath).toBe(file);
    expect(registry.get('blocked')).toBeUndefined();
  });

  it('does not poll a never-present optional root after reconciliation or retry', async () => {
    const { registry, managed, root, watchers, base } = fixture('optional');
    const optional = path.join(base, 'optional');
    registry.once('skill:loaded', () => mkdirSync(managed));
    await registry.load();
    expect(watchers.has(managed)).toBe(true);
    const stat = vi.spyOn(fs, 'statSync');
    syncBuiltinESMExports();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    registry.list();
    expect.soft(stat.mock.calls.some(([dir]) => dir === optional)).toBe(false);

    // A real outage still needs to be retried, even with other roots absent.
    renameSync(managed, path.join(base, 'moved'));
    watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    clock.mockReturnValue(now + 250);
    registry.list();
    mkdirSync(managed);
    writeFileSync(path.join(managed, 'late.skill.md'), SKILL_CONTENT.replace(name, 'late'));
    clock.mockReturnValue(now + 500);
    expect(registry.get('late')?.tier).toBe('managed');
    stat.mockClear();
    clock.mockReturnValue(now + 750);
    registry.list();
    expect(stat.mock.calls.some(([dir]) => dir === optional)).toBe(false);

    mkdirSync(optional);
    const late = path.join(optional, 'optional.skill.md');
    writeFileSync(late, SKILL_CONTENT.replace(name, 'optional'));
    expect(watchers.has(optional)).toBe(false);
    expect(registry.get('optional')).toBeUndefined();
    await registry.reloadAll();
    expect(watchers.has(optional)).toBe(true);
    expect(registry.get('optional')?.sourcePath).toBe(late);
  });

  it('does not start readdir after a newly appeared root triggers shutdown', async () => {
    const { registry, managed, root, file } = fixture(true, directory => {
      if (directory === root) throw Object.assign(new Error('quota'), { code: 'EMFILE' });
    });
    renameSync(root, managed);
    registry.once('skill:loaded', () => {
      mkdirSync(root);
      writeFileSync(file, SKILL_CONTENT);
    });
    registry.once('skill:error', () => registry.shutdown());
    const read = vi.spyOn(fsPromises, 'readdir');
    const result = await Promise.allSettled([registry.load()]);
    expect(read).not.toHaveBeenCalledWith(root, expect.anything());
    expect(result[0]).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
  });

  it('leaves a replacement installed by an unload listener out of the old child scan', async () => {
    const { registry, root, watchers, file, base } = fixture();
    const child = path.join(root, 'one');
    const manifest = path.join(child, 'SKILL.md');
    mkdirSync(child);
    renameSync(file, manifest);
    await registry.load();
    renameSync(manifest, path.join(base, 'gone'));
    registry.once('skill:unloaded', () => {
      registry.shutdown();
      writeFileSync(manifest, SKILL_CONTENT.replace(name, 'replacement'));
      registry.registerSkillFileSync(manifest);
    });
    watchers.get(child)!.emit('event', 'rename', null);
    expect(registry.get('replacement')?.sourcePath).toBe(manifest);
  });

  it.each(['rename', 'change', 'reload', 'invalid', 'blocked'])('clears a transient read incident after %s', async kind => {
    const { registry, file, base, watchers, root } = fixture();
    await registry.load();
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    expect(await registry.reload(name)).toBe(false);
    expect(registry.getWatchHealth().reason).toBe('busy');
    if (kind === 'invalid' || kind === 'blocked') writeFileSync(file, kind === 'invalid' ? '---\nname: [' : blocked);
    else renameSync(file, path.join(base, 'gone'));
    if (kind === 'rename' || kind === 'change') {
      const registration = vi.spyOn(registry, 'registerSkillFile');
      watchers.get(root)!.emit('event', kind, path.basename(file));
      expect(registration).toHaveBeenCalledOnce();
      await expect(registration.mock.results[0]!.value).rejects.toMatchObject({ code: 'ENOENT' });
    } else expect(await registry.reload(name)).toBe(false);
    expect.soft(registry.getWatchHealth().degraded).toBe(false);
    if (kind !== 'invalid') expect(registry.get(name)).toBeUndefined();
  });

  it('updates the reason without repeating a warning for the same path and code', async () => {
    const { registry } = fixture();
    await registry.load();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(denied);
    expect(await registry.reload(name)).toBe(false);
    expect(registry.getWatchHealth().reason).toBe('denied');
    vi.spyOn(scanner, 'scanFile').mockImplementationOnce(() => { throw denied; });
    expect(await registry.reload(name)).toBe(false);
    expect(registry.getWatchHealth().reason).toBe('Skill scan incomplete: EACCES');
    expect(warn).toHaveBeenCalledOnce();
  });

  it('logs the first watcher quota even when another error is active', async () => {
    const { registry, root, watchers } = fixture();
    await registry.load();
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    await registry.reload(name);
    for (const code of ['EMFILE', 'ENOSPC']) {
      watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code }));
    }
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('falling back'), expect.objectContaining({ code: 'EMFILE' }));
    expect(debug.mock.calls.filter(([message]) => String(message).includes('falling back'))).toHaveLength(1);
    expect(registry.getWatchHealth().reason).toBe('busy');
  });

  it('observes a workspace created while loading the managed tier', async () => {
    const { registry, managed, root, watchers } = fixture(true);
    renameSync(root, managed);
    const child = path.join(root, 'demo');
    const manifest = path.join(child, 'SKILL.md');
    registry.once('skill:loaded', () => {
      mkdirSync(child, { recursive: true });
      writeFileSync(manifest, SKILL_CONTENT);
    });
    await registry.load();
    expect(registry.get(name)?.sourcePath).toBe(manifest);
    expect(watchers.has(root)).toBe(true);
    expect(watchers.has(child)).toBe(true);
    const updated = vi.fn();
    registry.on('skill:loaded', updated);
    writeFileSync(manifest, SKILL_CONTENT + 'updated');
    const change = vi.spyOn(registry, 'registerSkillFile');
    watchers.get(child)!.emit('event', 'change', 'SKILL.md');
    expect(change).toHaveBeenCalledWith(manifest, 'workspace');
    await change.mock.results[0]!.value;
    expect(updated).toHaveBeenCalledOnce();
    expect(registry.get(name)?.content.rawMarkdown).toContain('updated');
  });

  it.each(['reload', 'change'])('re-arms the same incident after direct %s recovery', async route => {
    const { registry, file } = fixture();
    await registry.load();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const read = vi.spyOn(fsPromises, 'readFile');
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const refresh = () => route === 'reload'
      ? registry.reload(name)
      : registry['handleFileChange']('workspace', file, 'change');

    read.mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    await refresh();
    await refresh();
    expect(errors).toHaveBeenCalledOnce();
    expect(registry.getWatchHealth().reason).toBe('busy');
    await refresh();
    expect.soft(registry.getWatchHealth()).toEqual({ watcherCount: 1, degraded: false, reason: null });
    read.mockRejectedValueOnce(busy);
    await refresh();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps the other incident when one file recovers directly', async () => {
    const { registry, root } = fixture();
    writeFileSync(path.join(root, 'second.skill.md'), SKILL_CONTENT.replace(name, 'second'));
    await registry.load();
    const read = vi.spyOn(fsPromises, 'readFile');
    read.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    expect(await registry.reload(name)).toBe(false);
    read.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    expect(await registry.reload('second')).toBe(false);
    expect(await registry.reload(name)).toBe(true);
    expect(registry.getWatchHealth().reason).toBe('denied');
    expect(await registry.reload('second')).toBe(true);
    expect(registry.getWatchHealth().degraded).toBe(false);
  });

  it('replaces a recovered quota incident with the current read error on rescan', async () => {
    let exhausted = true;
    const { registry, file } = fixture(false, () => {
      if (exhausted) throw Object.assign(new Error('quota'), { code: 'EMFILE' });
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await registry.load();
    expect(registry.getWatchHealth().reason).toMatch(/^EMFILE:/);
    expect(warn).not.toHaveBeenCalled();
    exhausted = false;
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => {
      if (p === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(p, opts);
    });
    syncBuiltinESMExports();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    for (let cycle = 0; cycle < 2; cycle++) {
      now.mockReturnValue(Date.now() + 1_000);
      expect(registry.get(name)?.sourcePath).toBe(file);
      expect.soft(registry.getWatchHealth()).toEqual({ watcherCount: 1, degraded: true, reason: 'denied' });
    }
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ directory: file, code: 'EACCES' }));
  });

  it.each(['edit', 'remove', 'script', 'root file'])('sees a change as the observer is installed (%s)', async kind => {
    const { registry, root, file, base } = fixture(false, directory => {
      if (directory !== (kind === 'root file' ? root : child)) return;
      if (kind === 'remove') renameSync(manifest, path.join(base, 'removed'));
      else if (kind === 'edit') writeFileSync(manifest, SKILL_CONTENT + 'updated');
      else if (kind === 'script') writeFileSync(path.join(child, 'extra.js'), 'eval("test")');
      else writeFileSync(file, blocked);
    });
    const child = path.join(root, 'child');
    const manifest = path.join(child, 'SKILL.md');
    if (kind !== 'root file') {
      mkdirSync(child);
      renameSync(file, manifest);
    }
    await registry.load();
    if (kind === 'edit') expect(registry.get(name)?.content.rawMarkdown).toContain('updated');
    else expect(registry.get(name)).toBeUndefined();
  });

  it('reconciles an event delivered before load completes', async () => {
    const { registry, root, file, watchers } = fixture();
    registry.once('skill:loaded', () => {
      writeFileSync(file, blocked);
      watchers.get(root)?.emit('event', 'change', path.basename(file));
    });
    await registry.load();
    expect(registry.get(name)).toBeUndefined();
  });

  it('recognizes relative paths during child refresh and absolute re-registration', async () => {
    const { registry, root, file, watchers, base } = fixture(false, undefined, repoScratchRoot(process.cwd()));
    const child = path.join(root, 'child');
    mkdirSync(child);
    renameSync(file, path.join(base, 'pending'));
    await registry.load();
    const absolute = path.join(child, 'SKILL.md');
    renameSync(path.join(base, 'pending'), absolute);
    registry.registerSkillFileSync(absolute);
    const unloaded = vi.fn();
    const loaded = vi.fn();
    registry.on('skill:unloaded', unloaded);
    registry.on('skill:loaded', loaded);
    const relative = path.relative(process.cwd(), absolute);
    expect(path.isAbsolute(relative)).toBe(false);
    const active = await registry.registerSkillFile(relative);
    expect(registry.get(name)).toBe(active);
    expect.soft(unloaded).not.toHaveBeenCalled();
    expect.soft(loaded).not.toHaveBeenCalled();
    renameSync(absolute, path.join(base, 'gone'));
    watchers.get(child)!.emit('event', 'rename', null);
    expect(registry.get(name)).toBeUndefined();
  });

  it.each(['file', 'scanner', 'root', 'child', 'reload'])('retries a locked %s without repeating errors or replacing watchers', async kind => {
    const { root, file, registry, watchers } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    await registry.load();
    const before = registry.get(name);
    writeFileSync(manifest, SKILL_CONTENT + 'updated');
    const handles = [...watchers.entries()];
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const errors = vi.fn();
    registry.on('skill:error', errors);
    const denied = Object.assign(new Error('locked'), { code: 'EACCES' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const read = fs.readFileSync;
    const readdir = fs.readdirSync;
    const open = fs.openSync;
    let locked = true;
    let attempts = 0;
    const target = kind === 'root' ? root : kind === 'child' ? child : manifest;
    const failure = kind === 'reload' ? 'file' : target === manifest ? kind : 'directory';
    function check(p: unknown, stage: string) {
      if (p === target && stage === failure && locked) {
        attempts++;
        throw denied;
      }
    }
    vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => { check(p, 'file'); return read(p, opts); });
    vi.spyOn(fs, 'readdirSync').mockImplementation((p, opts) => { check(p, 'directory'); return readdir(p, opts); });
    vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => { check(p, 'scanner'); return open(p, flags, mode); });
    syncBuiltinESMExports();
    if (kind === 'reload') {
      vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce(denied);
      expect(await registry.reload(name)).toBe(false);
    } else registry['rescanWatchedTiersSync']();
    for (let cycle = 0; cycle < 2; cycle++) {
      now.mockReturnValue(Date.now() + 250);
      expect(registry.get(name)).toBe(before);
    }
    expect(attempts).toBeGreaterThanOrEqual(kind === 'reload' ? 2 : 3);
    expect(warn).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledOnce();
    for (const [dir, handle] of handles) expect(watchers.get(dir)).toBe(handle);
    locked = false;
    now.mockReturnValue(Date.now() + 250);
    expect(registry.get(name)?.content.rawMarkdown).toContain('updated');
    expect(registry.getWatchHealth().degraded).toBe(false);
    locked = true;
    registry['rescanWatchedTiersSync']();
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it.each(['registration', 'change'])('wraps non-Error failures during %s', async route => {
    const { registry, file } = fixture();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    if (route === 'registration') {
      vi.spyOn(fs, 'statSync').mockImplementationOnce(() => { throw { code: 'EBUSY' }; });
      syncBuiltinESMExports();
      registry.registerSkillFileSync(file);
    } else {
      vi.spyOn(fsPromises, 'readFile').mockRejectedValueOnce('read failed');
      await registry['handleFileChange']('workspace', file, 'change');
    }
    expect(errors).toHaveBeenCalledWith(file, expect.any(Error));
  });

  it('does not lose an unread child during initial discovery, and retries it on demand', async () => {
    const { registry, root } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    const file = path.join(child, 'SKILL.md');
    writeFileSync(file, SKILL_CONTENT.replace(name, 'recovered'));
    const errors = vi.fn();
    registry.on('skill:error', errors);
    const denied = Object.assign(new Error('locked'), { code: 'EPERM' });
    const readdir = fs.readdirSync;
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementation((dir, options) => {
      if (dir === child) throw denied;
      return readdir(dir, options);
    });
    syncBuiltinESMExports();
    await registry.load();
    expect(errors).toHaveBeenCalledWith(child, denied);
    expect(errors).toHaveBeenCalledOnce();
    expect(registry.getWatchHealth().degraded).toBe(true);
    spy.mockRestore();
    syncBuiltinESMExports();
    expect(registry.get('recovered')?.sourcePath).toBe(file);
    expect(registry.get(name)).toBeDefined();
    expect(registry.getWatchHealth().degraded).toBe(false);
  });

  it('revokes a registered manifest when another hard link is refused', async () => {
    const { root, file, registry } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    registry.registerSkillFileSync(manifest);
    expect(registry.get(name)?.sourcePath).toBe(manifest);
    const alias = path.join(child, 'skill.md');
    // Case-insensitive volumes already resolve both spellings. Exercise a real link there too.
    const link = fs.existsSync(alias) ? file : alias;
    fs.linkSync(manifest, link);
    writeFileSync(link, blocked);
    await registry.registerSkillFile(link);
    expect(registry.get(name)).toBeUndefined();
  });

  function foldVolume(platform: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'darwin') {
    const { restrictionPath } = comparison;
    vi.spyOn(comparison, 'restrictionPath').mockImplementation(value => restrictionPath(value, platform));
  }

  describe('case-aware reconciliation', () => {
    function caseVolume(base: string, aliases: Map<string, string>, zero = true) {
      const platform = process.platform === 'win32' ? 'win32' : 'darwin';
      foldVolume(platform);
      const stat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) => {
        const info = stat(aliases.get(String(p)) ?? p, options);
        if (zero && info && String(p).startsWith(base + path.sep)) info.ino = typeof info.ino === 'bigint' ? 0n : 0;
        return info;
      }) as typeof stat);
      syncBuiltinESMExports();
    }

    // The native lookup expands the 8.3 component. The remaining case
    // difference still needs the directory/entry checks of caseVolume.
    // The `~7` suffix avoids the `~1` names NTFS already gives these directories.
    function shortRoot(short: string, expanded: string) {
      mkdirSync(short);
      const native = fs.realpathSync.native;
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
        const real = native(p);
        return real === short || real.startsWith(short + path.sep)
          ? expanded + real.slice(short.length) : real;
      }) as typeof native);
      return (target: string) => { expanded = target; };
    }

    it.each(['manifest', 'support'])('revokes a reassigned hard link on %s refusal', async kind => {
      const { registry, root, file, base } = fixture();
      const child = path.join(root, 'my-long-skill');
      const other = path.join(root, 'my-long-other');
      const short = path.join(root, 'MY-LON~1');
      const reassign = shortRoot(short, child);
      const alias = path.join(short, 'SKILL.md');
      const linked = path.join(other, 'SKILL.md');
      mkdirSync(child);
      mkdirSync(other);
      renameSync(file, path.join(child, 'SKILL.md'));
      fs.linkSync(path.join(child, 'SKILL.md'), alias);
      fs.linkSync(alias, linked);
      registry.registerSkillFileSync(alias);
      expect(registry.get(name)?.sourcePath).toBe(alias);
      reassign(other);
      if (kind === 'manifest') {
        renameSync(child, path.join(base, 'gone'));
        writeFileSync(linked, blocked);
      } else {
        writeFileSync(path.join(other, 'extra.js'), 'eval("bad")');
      }
      await registry.registerSkillFile(linked);
      expect(registry.get(name)).toBeUndefined();
    });

    it('keeps a locked case sibling when a former root is missing', async () => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, root);
      registry['config'].workspacePath = short;
      await registry.load();
      foldVolume();
      const upper = path.join(base, 'WORKSPACE');
      renameSync(root, path.join(base, 'moved'));
      renameSync(path.join(base, 'moved'), upper);
      const sibling = registry.registerSkillFileSync(path.join(upper, path.basename(file)));
      expect(sibling).toBeDefined();
      reassign(short);
      // Model a case-sensitive volume even if the host folds these two names.
      const stat = fs.statSync;
      const lstat = fs.lstatSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p, options) => {
        if (p === root) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        return stat(p, options);
      }) as typeof stat);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) => {
        if (p === upper) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        return lstat(p, options);
      }) as typeof lstat);
      syncBuiltinESMExports();
      registry['rescanWatchedTiersSync']();
      expect(registry.getWatchHealth().degraded).toBe(true);
      expect(registry.get(name)).toBe(sibling);
    });

    it('stops checking candidates of the same name when the load generation changes', () => {
      const { registry, root, file } = fixture();
      const second = path.join(root, 'second.skill.md');
      writeFileSync(second, SKILL_CONTENT);
      registry.registerSkillFileSync(file);
      registry.registerSkillFileSync(second);
      expect(registry['candidatesByName'].get(name)?.size).toBe(2);
      const matches = vi.fn(() => {
        registry.shutdown();
        return false;
      });
      registry['revokeCandidates'](matches);
      expect(matches).toHaveBeenCalledOnce();
    });

    it.each(['replace', 'shutdown'])('defers former manifest errors until after revocation (%s)', async action => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, root);
      registry['config'].workspacePath = short;
      await registry.load();
      const second = path.join(root, 'second.skill.md');
      const replacement = path.join(base, 'replacement.skill.md');
      writeFileSync(second, SKILL_CONTENT);
      writeFileSync(replacement, SKILL_CONTENT);
      registry.registerSkillFileSync(file);
      registry.registerSkillFileSync(second);
      const resume = registry.pauseWatching();
      reassign(short);
      resume();
      expect(registry['candidatesByName'].get(name)?.size).toBe(2);
      if (action === 'replace') renameSync(second, path.join(base, 'gone'));
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p, options) => {
        if (p === file || (action === 'shutdown' && p === second)) {
          throw Object.assign(new Error('locked'), { code: 'EACCES' });
        }
        return stat(p, options);
      }) as typeof stat);
      syncBuiltinESMExports();
      const errors: string[] = [];
      registry.on('skill:error', source => {
        errors.push(source);
        if (action === 'shutdown') registry.shutdown();
        else {
          registry.unload(name);
          registry.registerSkillFileSync(replacement);
        }
      });
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
      const active = registry.get(name);
      expect(errors).toEqual([file]);
      if (action === 'shutdown') {
        expect(registry.getWatchHealth().degraded).toBe(false);
      } else {
        expect(active?.sourcePath).toBe(replacement);
        registry['revokeSkillFile'](replacement);
        expect(registry.get(name)).toBeUndefined();
      }
    });

    it('keeps a neighbor registered after reassignment of an unresolved short root', async () => {
      const { registry, base, root, watchers } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, short);
      const watched = path.join(short, 'child');
      mkdirSync(watched);
      registry['config'].workspacePath = short;
      await registry.load();
      renameSync(root, path.join(base, 'old-long'));
      renameSync(short, path.join(base, 'old-short'));
      const sibling = path.join(base, 'workspace-neighbor');
      const other = path.join(sibling, 'child', 'SKILL.md');
      mkdirSync(path.dirname(other), { recursive: true });
      writeFileSync(other, SKILL_CONTENT.replace(name, 'neighbor'));
      mkdirSync(watched, { recursive: true });
      fs.linkSync(other, path.join(watched, 'SKILL.md'));
      reassign(sibling);
      const neighbor = registry.registerSkillFileSync(other);
      expect(neighbor).toBeDefined();
      renameSync(short, path.join(base, 'new-short'));
      watchers.get(watched)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect(registry.get('neighbor')).toBe(neighbor);
    });

    it.each(['ENOENT', 'EACCES'])('retires a missing former manifest during a degraded rescan (%s)', async code => {
      const { registry, root, base, file, watchers } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, root);
      registry['config'].workspacePath = short;
      await registry.load();
      const skill = registry.registerSkillFileSync(file);
      expect(skill).toBeDefined();
      const resume = registry.pauseWatching();
      reassign(short);
      resume();
      expect(registry.get(name)).toBe(skill);
      watchers.get(short)!.emit('error', Object.assign(new Error('quota'), { code: 'ENOSPC' }));
      expect(registry.getWatchHealth().degraded).toBe(true);
      renameSync(file, path.join(base, 'gone'));
      if (code === 'ENOENT') renameSync(short, path.join(base, 'lost-short'));
      else {
        const stat = fs.statSync;
        vi.spyOn(fs, 'statSync').mockImplementation(((dir, options) => {
          if (dir === short) throw Object.assign(new Error('locked'), { code });
          return stat(dir, options);
        }) as typeof stat);
        const list = fs.readdirSync;
        vi.spyOn(fs, 'readdirSync').mockImplementation((dir, options) => {
          if (dir === short) throw Object.assign(new Error('locked'), { code });
          return list(dir, options);
        });
        syncBuiltinESMExports();
      }
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
      expect(registry.get(name)).toBeUndefined();
      expect(registry['knownWatchRoots'].get('workspace:' + short)?.former.size).toBe(0);
    });

    it.each(['file', 'directory'])('retires a former root on public lookup after losing its %s', async loss => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, root);
      registry['config'].workspacePath = short;
      await registry.load();
      const skill = registry.registerSkillFileSync(file);
      expect(skill).toBeDefined();
      const resume = registry.pauseWatching();
      reassign(short);
      resume();
      expect(registry.get(name)).toBe(skill);
      expect(registry.getWatchHealth().degraded).toBe(false);
      renameSync(loss === 'file' ? file : root, path.join(base, 'gone'));
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
      expect(registry.get(name)).toBeUndefined();
      expect(registry['knownWatchRoots'].get('workspace:' + short)?.former.size).toBe(0);
    });

    it.each(['present', 'locked', 'shared', 'case'])('rechecks a former short root (%s)', async route => {
      const { registry, root, base, file } = fixture();
      // NTFS can already have assigned this spelling to workspace.
      const occupied = path.join(base, 'WORKSP~1');
      if (!fs.existsSync(occupied)) mkdirSync(occupied);
      let short = occupied;
      for (let suffix = 2; fs.existsSync(short); suffix++) short = path.join(base, 'WORKSP~' + suffix);
      const reassign = shortRoot(short, root);
      registry['config'].workspacePath = short;
      if (route === 'shared') registry['config'].managedPath = short;
      await registry.load();
      const upper = path.join(base, 'WORKSPACE');
      if (route === 'case') {
        foldVolume();
        if (!fs.existsSync(upper)) {
          mkdirSync(upper);
          fs.linkSync(file, path.join(upper, path.basename(file)));
        }
      }
      const source = route === 'case' ? path.join(upper, path.basename(file)) : file;
      registry.registerSkillFileSync(source);
      expect(registry.get(name)?.tier).toBe('workspace');
      reassign(short);
      if (route === 'locked' || route === 'present') {
        const stat = fs.statSync;
        const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p, options) => {
          if (route === 'locked' && p === root) throw Object.assign(new Error('busy'), { code: 'EACCES' });
          return stat(p, options);
        }) as typeof stat);
        syncBuiltinESMExports();
        registry['rescanWatchedTiersSync']();
        expect(registry['skills'].has(name)).toBe(true);
        spy.mockRestore();
        syncBuiltinESMExports();
      }
      renameSync(root, path.join(base, 'gone'));
      if (route === 'case' && fs.existsSync(upper)) renameSync(upper, path.join(base, 'gone-upper'));
      registry['rescanWatchedTiersSync']();
      expect(registry.get(name)).toBeUndefined();
    });

    it.each(['gone', 'reassigned', 'unload', 'reload', 'resume', 'revoked'] as const)(
      'uses the registered child key after a short name is lost (%s)', async route => {
        const { registry, root, file, base, watchers } = fixture();
        const child = path.join(root, 'my-long-skill');
        const sibling = path.join(root, 'my-long-other');
        const manifest = path.join(child, 'SKILL.md');
        const other = path.join(sibling, 'SKILL.md');
        mkdirSync(child);
        renameSync(file, manifest);
        await registry.load();
        const resume = route === 'resume' ? registry.pauseWatching() : undefined;
        const fallback = route === 'unload' || route === 'revoked';
        mkdirSync(sibling);
        writeFileSync(other, fallback ? SKILL_CONTENT + 'Fallback' : SKILL_CONTENT.replace(name, 'neighbor'));
        const neighbor = registry.registerSkillFileSync(other);
        const short = path.join(root, 'MY-LON~7');
        const alias = path.join(short, 'SKILL.md');
        const reassign = shortRoot(short, child);
        fs.linkSync(manifest, alias);
        registry.registerSkillFileSync(alias);
        expect(registry.get(name)?.sourcePath).toBe(alias);
        expect(registry['candidatesByName'].get(name)?.get(manifest)?.skill).toBe(registry.get(name));

        const disappear = () => {
          renameSync(child, path.join(base, 'gone'));
          renameSync(short, path.join(base, 'old-short'));
          if (route === 'gone') return;
          mkdirSync(short);
          fs.linkSync(other, alias);
          reassign(sibling);
        };
        if (route === 'gone' || route === 'reassigned') {
          const list = fs.readdirSync;
          vi.spyOn(fs, 'readdirSync').mockImplementationOnce((dir, options) => {
            expect(dir).toBe(child);
            disappear();
            return list(dir, options);
          });
          syncBuiltinESMExports();
          watchers.get(child)!.emit('event', 'rename', null);
        } else {
          disappear();
          if (route === 'unload') registry.unload(name);
          if (route === 'revoked') watchers.get(child)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
          if (route === 'reload') expect(await registry.reload(name)).toBe(false);
          resume?.();
        }
        expect(registry.get(name)).toBe(fallback ? neighbor : undefined);
        if (!fallback) expect(registry.get('neighbor')).toBe(neighbor);
      },
    );

    it.each(['error', 'listing', 'reassigned', 'rescan', 'home', 'retry', 'retry-reassigned'])('retires a long path on a short root child event alone (%s)', async route => {
      const { registry, root, base, file, watchers } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const reassign = shortRoot(short, root);
      if (route === 'home') {
        vi.stubEnv('HOME', base);
        vi.stubEnv('USERPROFILE', base);
      }
      registry['config'].workspacePath = route === 'home' ? '~/WORKSP~7/' : short;
      if (route.startsWith('retry')) reassign(short);
      const watched = path.join(short, 'child');
      mkdirSync(watched);
      try { await registry.load(); } finally {
        if (route === 'home') vi.unstubAllEnvs();
      }
      if (route.startsWith('retry')) reassign(root);
      const child = path.join(root, 'child');
      mkdirSync(child);
      const manifest = path.join(child, 'SKILL.md');
      renameSync(file, manifest);
      registry.registerSkillFileSync(manifest);
      expect(registry.get(name)?.sourcePath).toBe(manifest);
      const disappear = () => {
        renameSync(short, path.join(base, 'lost-short'));
        renameSync(root, path.join(base, 'lost-long'));
      };
      if (route === 'reassigned' || route === 'retry-reassigned' || route === 'rescan' || route === 'home') {
        disappear();
        const sibling = path.join(base, 'workspace-neighbor');
        const other = path.join(sibling, 'child', 'SKILL.md');
        mkdirSync(path.dirname(other), { recursive: true });
        writeFileSync(other, SKILL_CONTENT.replace(name, 'neighbor'));
        registry.registerSkillFileSync(other);
        reassign(sibling);
        mkdirSync(watched, { recursive: true });
        fs.linkSync(other, path.join(watched, 'SKILL.md'));
        if (route === 'rescan') registry['rescanWatchedTiersSync']();
        else watchers.get(watched)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
        expect.soft(registry.get('neighbor')).toBeDefined();
      } else if (route === 'retry') {
        renameSync(child, path.join(base, 'lost-child'));
        renameSync(watched, path.join(base, 'lost-alias'));
        watchers.get(watched)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
      } else if (route === 'error') {
        disappear();
        watchers.get(watched)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
      } else {
        const list = fs.readdirSync;
        vi.spyOn(fs, 'readdirSync').mockImplementationOnce((dir, options) => {
          expect(dir).toBe(watched);
          disappear();
          return list(dir, options);
        });
        syncBuiltinESMExports();
        watchers.get(watched)!.emit('event', 'rename', null);
      }
      expect(registry.get(name)).toBeUndefined();
    });

    it.each(['gone', 'present'])('does not promote a hidden short path after reassignment (long name %s)', async state => {
      const { registry, base, managed } = fixture(true);
      const short = path.join(base, 'MANAGE~7');
      const reassign = shortRoot(short, managed);
      mkdirSync(managed);
      const original = path.join(managed, 'demo.skill.md');
      writeFileSync(original, SKILL_CONTENT);
      const alias = path.join(short, 'demo.skill.md');
      fs.linkSync(original, alias);
      await registry.load();
      registry.registerSkillFileSync(alias, 'managed');
      if (state === 'gone') renameSync(managed, path.join(base, 'gone'));
      renameSync(short, path.join(base, 'old-short'));
      const sibling = path.join(base, 'new-package');
      mkdirSync(sibling);
      mkdirSync(short);
      writeFileSync(alias, blocked);
      fs.linkSync(alias, path.join(sibling, 'demo.skill.md'));
      reassign(sibling);
      registry.unload(name);
      expect(registry.get(name)).toBeUndefined();
    });

    it('does not inherit a workspace origin through a differently cased ancestor link', context => {
      const { registry, root, base } = fixture();
      const alias = path.join(base, 'WORKSPACE');
      if (fs.existsSync(alias) || !canCreateSymlink('dir')) context.skip('Requires distinct names and directory links');
      const skills = path.join(root, 'skills');
      mkdirSync(skills);
      fs.symlinkSync(root, alias, 'dir');
      registry['config'].workspacePath = skills;
      foldVolume();
      const other = path.join(alias, 'skills', 'demo.skill.md');
      expect(registry['inferSourceOrigin'](other, 'managed')).toBe('managed-codebuddy');
    });

    it('keeps a locked case rename by the registered key when the short spelling stops expanding', () => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      shortRoot(short, root);
      const alias = path.join(short, path.basename(file));
      fs.linkSync(file, alias);
      const before = registry.registerSkillFileSync(alias);
      renameSync(short, path.join(base, 'lost-short'));
      const listed = path.join(root, 'Demo.skill.md');
      renameSync(file, path.join(base, 'pending'));
      renameSync(path.join(base, 'pending'), listed);
      foldVolume();
      vi.spyOn(scanner, 'scanFile').mockImplementationOnce(() => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      registry['rescanWatchedTiersSync']();
      expect(registry.getWatchHealth().degraded).toBe(true);
      expect(registry.get(name)).toBe(before);
    });

    it.for([false, true])('keeps the inaccessible winner when watchEnabled is %s', async (watch, context) => {
      const { registry, root, base, file } = fixture();
      const managed = path.join(base, 'WORKSPACE');
      if (fs.existsSync(managed)) context.skip('Requires two distinct case-sensitive entries');
      mkdirSync(managed);
      const lower = path.join(managed, path.basename(file));
      writeFileSync(lower, SKILL_CONTENT + 'Managed copy');
      registry['config'].managedPath = managed;
      registry['config'].watchEnabled = watch;
      foldVolume();
      await registry.load();
      const winner = registry.get(name);
      expect(winner?.sourcePath).toBe(path.join(root, 'demo.skill.md'));
      const loaded = vi.fn();
      registry.on('skill:loaded', loaded);
      const stat = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) => {
        if (p === file) throw Object.assign(new Error('locked winner'), { code: 'EACCES' });
        return stat(p, options);
      }) as typeof stat);
      syncBuiltinESMExports();
      await registry.registerSkillFile(lower, 'managed');
      // Observe before get() can repair the error through an on-demand scan.
      expect(registry['skills'].get(name)).toBe(winner);
      expect(registry['candidatesByName'].get(name)?.get(file)?.skill).toBe(winner);
      expect(loaded).not.toHaveBeenCalled();
      expect(registry.getWatchHealth().degraded).toBe(watch);
      expect(registry.get(name)).toBe(winner);
    });

    it('keeps the winning priority across an inconclusive zero-inode alias and an agents read', async () => {
      const { registry, root, base, file } = fixture();
      const alternate = path.join(base, 'WORKSPACE');
      const agents = path.join(base, 'agents');
      const alias = path.join(base, 'WORKSP~7');
      registry['config'].agentsWorkspacePath = agents;
      registry['config'].claudeWorkspacePath = alias;
      registry['config'].watchEnabled = false;
      await registry.load();
      const winner = registry.get(name);
      expect(winner?.sourcePath).toBe(file);
      // Supply the second spelling without listing two distinct workspace directories.
      shortRoot(alias, alternate);
      const second = path.join(alias, path.basename(file));
      fs.linkSync(file, second);
      caseVolume(base, new Map([[alternate, root], [path.join(alternate, path.basename(file)), file]]));
      await registry.registerSkillFile(second);
      expect.soft(registry['candidatesByName'].get(name)?.get(file)?.origin).toBe('workspace-codebuddy');
      mkdirSync(agents);
      const middle = path.join(agents, 'demo.skill.md');
      writeFileSync(middle, SKILL_CONTENT + 'Agents copy');
      await registry.registerSkillFile(middle);
      expect(registry.get(name)).toBe(winner);
    });

    it.each(['managed', 'bundled'] as const)('caps an uncertain %s root even for the default tier', async tier => {
      const { registry, base, file } = fixture();
      const configured = path.join(base, 'VENDOR');
      const actual = path.join(base, 'vendor');
      registry['config'][tier === 'managed' ? 'managedPath' : 'bundledPath'] = configured;
      await registry.load();
      mkdirSync(actual);
      const lower = path.join(actual, 'demo.skill.md');
      writeFileSync(lower, SKILL_CONTENT + 'Vendor copy');
      caseVolume(base, new Map([[configured, actual]]));
      // Force the uncertain comparison even if native realpath folds VENDOR.
      const native = fs.realpathSync.native;
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) =>
        String(p) === configured ? configured : native(p)) as typeof native);
      expect(paths.pathSpelling(configured)).toBe(configured);
      await registry.registerSkillFile(lower);
      expect(registry.get(name)?.sourcePath).toBe(file);
      expect(registry['candidatesByName'].get(name)?.get(lower)?.origin)
        .toBe(tier === 'managed' ? 'managed-codebuddy' : 'bundled');
    });

    it('caps an uncertain custom short root after expansion and case folding', async () => {
      const { registry, base, file } = fixture();
      const short = path.join(base, 'VENDOR~7');
      const expanded = path.join(base, 'VENDOR-PACKS');
      const actual = path.join(base, 'vendor-packs');
      registry['config'].claudeWorkspacePath = short;
      await registry.load();
      mkdirSync(actual);
      const lower = path.join(actual, 'demo.skill.md');
      writeFileSync(lower, SKILL_CONTENT);
      shortRoot(short, expanded);
      caseVolume(base, new Map([[expanded, actual]]));
      await registry.registerSkillFile(lower);
      expect(registry.get(name)?.sourcePath).toBe(file);
      expect(registry['candidatesByName'].get(name)?.get(lower)?.origin).toBe('workspace-claude');
    });

    it.each(['removal', 'refusal', 'incident'])('reconciles a short root and a case variant on %s', async action => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      const alternate = path.join(short, 'Demo.skill.md');
      const expanded = path.join(root, 'Demo.skill.md');
      shortRoot(short, root);
      caseVolume(base, new Map([[expanded, file]]), false);
      await registry.load();
      if (action === 'incident') {
        registry['reportWatchError'](alternate, Object.assign(new Error('busy'), { code: 'EBUSY' }));
        expect(registry.getWatchHealth().degraded).toBe(true);
        registry.registerSkillFileSync(file);
        expect(registry.getWatchHealth().degraded).toBe(false);
        return;
      }
      if (action === 'removal') {
        renameSync(file, path.join(base, 'gone'));
        await registry['handleFileChange']('workspace', alternate, 'rename');
      } else {
        writeFileSync(alternate, blocked);
        registry.registerSkillFileSync(alternate);
      }
      expect(registry.get(name)).toBeUndefined();
    });

    it('does not keep a locked replacement when a short root now expands to a different case', () => {
      const { registry, root, base, file } = fixture();
      const short = path.join(base, 'WORKSP~7');
      shortRoot(short, root);
      const alias = path.join(short, path.basename(file));
      fs.linkSync(file, alias);
      registry.registerSkillFileSync(alias);
      expect(registry.get(name)?.sourcePath).toBe(alias);

      // Both names now resolve to a new file, not the previously checked inode.
      renameSync(file, path.join(base, 'old'));
      renameSync(alias, path.join(base, 'old-alias'));
      const listed = path.join(root, 'Demo.skill.md');
      writeFileSync(listed, SKILL_CONTENT);
      const spelling = paths.pathSpelling;
      vi.spyOn(paths, 'pathSpelling').mockImplementation(p => p === alias ? listed : spelling(p));
      const read = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation((p, options) => {
        if (p === listed) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return read(p, options);
      });
      syncBuiltinESMExports();
      registry['rescanWatchedTiersSync']();
      expect(registry.getWatchHealth().degraded).toBe(true);
      expect(registry.get(name)).toBeUndefined();
    });

    it('retires a long registration when its watched short root disappears', async () => {
      const { registry, root, base, file, watchers } = fixture();
      const short = path.join(base, 'WORKSP~7');
      shortRoot(short, root);
      registry['config'].workspacePath = short;
      await registry.load();
      registry.registerSkillFileSync(file);
      expect(registry.get(name)?.sourcePath).toBe(file);
      renameSync(short, path.join(base, 'lost-short'));
      renameSync(root, path.join(base, 'lost-long'));
      watchers.get(short)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
      expect(registry.get(name)).toBeUndefined();
    });

    it('retires a hidden short root before its missing directory is recreated', async () => {
      const { registry, base, managed, file } = fixture(true);
      const short = path.join(base, 'MANAGE~7');
      shortRoot(short, managed);
      const hidden = path.join(short, 'demo.skill.md');
      writeFileSync(hidden, SKILL_CONTENT);
      await registry.load();
      registry.registerSkillFileSync(hidden, 'managed');
      expect(registry.get(name)?.sourcePath).toBe(file);
      renameSync(short, path.join(base, 'lost'));
      registry['unloadSkillsUnder'](managed, 'managed');
      mkdirSync(short);
      writeFileSync(hidden, blocked);
      registry.unload(name);
      expect(registry.get(name)).toBeUndefined();
    });

    async function watchedVariant(part: 'root' | 'child' | 'file', zero = true) {
      const setup = fixture();
      const { registry, root, base, file } = setup;
      const child = path.join(root, 'child');
      const manifest = path.join(child, 'SKILL.md');
      mkdirSync(child);
      renameSync(file, manifest);
      const aliases = new Map<string, string>();
      caseVolume(base, aliases, zero);
      await registry.load();
      const actual = part === 'root' ? root : part === 'child' ? child : manifest;
      const variant = path.join(path.dirname(actual), part === 'file' ? 'skill.md' : path.basename(actual).toUpperCase());
      const alternate = path.join(variant, path.relative(actual, manifest));
      // Register a real file, then restore the spelling returned by the watcher.
      const move = (from: string, to: string) => {
        renameSync(from, path.join(base, 'pending'));
        renameSync(path.join(base, 'pending'), to);
      };
      move(actual, variant);
      aliases.set(actual, variant).set(manifest, alternate);
      await registry.registerSkillFile(alternate);
      move(variant, actual);
      aliases.clear();
      aliases.set(variant, actual).set(alternate, manifest);
      expect(registry.get(name)?.sourcePath).toBe(alternate);
      expect(registry.getWatchHealth().degraded).toBe(false);
      return { ...setup, child, manifest };
    }

    it.each(['direct', 'on demand', 'invalid', 'child'])('retires a lost zero-inode manifest (%s)', async route => {
      const parent = route === 'child' ? 'child' : 'root';
      const { registry, base, root, child, manifest, watchers } = await watchedVariant(parent);
      const refresh = () => {
        if (route === 'child') watchers.get(child)!.emit('event', 'rename', null);
        else if (route === 'direct') registry['rescanWatchedTiersSync']();
        else {
          watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
          // Setup lookups may already have used the on-demand rescan budget (Windows keeps a former root).
          vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
        }
      };
      if (route === 'invalid') writeFileSync(manifest, '---\nname: [');
      else renameSync(manifest, path.join(base, 'gone'));
      refresh();
      expect.soft(registry.get(name)).toBeUndefined();
      expect(registry.getWatchHealth().degraded).toBe(false);

      // Now exercise two real, distinct directories with the same folded name.
      const sibling = route === 'child' ? path.join(root, 'Child') : path.join(base, 'Workspace');
      if (!fs.existsSync(sibling)) {
        mkdirSync(sibling);
        const other = path.join(sibling, 'SKILL.md');
        writeFileSync(other, SKILL_CONTENT.replace(name, 'neighbor'));
        registry.registerSkillFileSync(other);
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
        refresh();
        expect(registry.get('neighbor')?.sourcePath).toBe(other);
      }
    });

    it('retires the variant when the child disappears between stat and listing', async () => {
      const { registry, child, base, watchers } = await watchedVariant('child', false);
      const list = fs.readdirSync;
      vi.spyOn(fs, 'readdirSync').mockImplementationOnce((dir, options) => {
        expect(dir).toBe(child);
        renameSync(child, path.join(base, 'gone'));
        return list(dir, options);
      });
      syncBuiltinESMExports();
      watchers.get(child)!.emit('event', 'rename', null);
      expect(registry.get(name)).toBeUndefined();
    });

    it('keeps a listed zero-inode spelling until rechecked and honors a later refusal', async () => {
      const { registry, child, manifest, watchers } = await watchedVariant('file');
      const unloaded = vi.fn();
      registry.on('skill:unloaded', unloaded);
      const read = vi.spyOn(registry, 'registerSkillFile');
      watchers.get(child)!.emit('event', 'rename', null);
      expect.soft(unloaded).not.toHaveBeenCalled();
      await read.mock.results[0]!.value;
      expect(registry.get(name)?.sourcePath).toBe(manifest);
      writeFileSync(manifest, blocked);
      watchers.get(child)!.emit('event', 'rename', null);
      await read.mock.results[1]!.value;
      expect(registry.get(name)).toBeUndefined();
      expect(unloaded).toHaveBeenCalledOnce();
    });

    it.for(['lstat', 'listing'])('recovers a distinct neighbor after a transient %s error', async (stage, context) => {
      const { registry, root, base, file } = fixture();
      const other = path.join(root, 'Demo.skill.md');
      if (fs.existsSync(other)) context.skip('Requires two distinct case-sensitive entries');
      writeFileSync(other, SKILL_CONTENT.replace(name, 'neighbor'));
      await registry.load();
      const stat = fs.lstatSync;
      caseVolume(base, new Map(), stage === 'listing');
      const denied = Object.assign(new Error('locked neighbor'), { code: 'EACCES' });
      const list = fs.readdirSync;
      let locked = true;
      if (stage === 'lstat') vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) => {
        if (locked && p === file) throw denied;
        return stat(p, options);
      }) as typeof stat);
      vi.spyOn(fs, 'readdirSync').mockImplementation((p, options) => {
        if (locked && stage === 'listing' && p === root) throw denied;
        return list(p, options);
      });
      syncBuiltinESMExports();
      writeFileSync(other, blocked);
      registry.registerSkillFileSync(other);
      expect(registry['skills'].has('neighbor')).toBe(false);
      expect(registry['skills'].has(name)).toBe(false);
      expect.soft(registry.getWatchHealth().degraded).toBe(true);
      locked = false;
      expect(registry.get(name)?.sourcePath).toBe(file);
      expect(registry.get('neighbor')).toBeUndefined();
      expect(registry.getWatchHealth().degraded).toBe(false);
    });

    it.each(['workspace-agents', 'workspace-claude', 'managed-agents'] as const)(
      'caps the priority of a custom zero-inode %s root', async origin => {
        const { base, root, file } = fixture();
        const tier = origin === 'managed-agents' ? 'managed' : 'workspace';
        const actual = path.join(base, 'vendor');
        const configured = path.join(base, 'VENDOR');
        const registry = new SkillRegistry({
          workspacePath: tier === 'workspace' ? root : '', managedPath: tier === 'managed' ? root : '',
          agentsWorkspacePath: origin === 'workspace-agents' ? configured : '',
          claudeWorkspacePath: origin === 'workspace-claude' ? configured : '',
          agentsManagedPath: tier === 'managed' ? configured : '', bundledPath: '', watchEnabled: false,
        });
        registries.push(registry);
        await registry.load();
        mkdirSync(actual);
        const lower = path.join(actual, 'demo.skill.md');
        writeFileSync(lower, SKILL_CONTENT);
        caseVolume(base, new Map([[configured, actual]]));
        await registry.registerSkillFile(lower, tier);
        expect.soft(registry.get(name)?.sourcePath).toBe(file);
        expect(registry['candidatesByName'].get(name)?.get(lower)?.origin).toBe(origin);
      },
    );

    it('clears a zero-inode read incident only for a proven native alias', () => {
      const { registry, base, file, root } = fixture();
      const other = path.join(root, 'Demo.skill.md');
      caseVolume(base, new Map([[other, file]]));
      const native = fs.realpathSync.native;
      let proven = false;
      vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p) =>
        p === other && !proven ? other : native(p === other ? file : p)) as typeof native);
      registry['reportWatchError'](other, Object.assign(new Error('busy'), { code: 'EBUSY' }));
      registry.registerSkillFileSync(file);
      expect(registry.getWatchHealth().degraded).toBe(true);
      proven = true;
      registry.registerSkillFileSync(file);
      expect(registry.getWatchHealth().degraded).toBe(false);
    });

    it('does not retain a removed package through a locked hard link in another package', async context => {
      const { registry, root, base, file, watchers } = fixture();
      const dir = path.join(root, 'pkg');
      const sibling = path.join(root, 'Pkg');
      mkdirSync(dir);
      if (fs.existsSync(sibling)) context.skip('Requires two distinct case-sensitive directories');
      const manifest = path.join(dir, 'SKILL.md');
      const other = path.join(sibling, 'SKILL.md');
      renameSync(file, manifest);
      await registry.load();
      mkdirSync(sibling);
      fs.linkSync(manifest, other);
      renameSync(manifest, path.join(base, 'gone'));
      caseVolume(base, new Map(), false);
      vi.spyOn(scanner, 'scanFile').mockImplementationOnce(() => {
        throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      });
      watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
      expect.soft(registry.get(name)).toBeUndefined();
      expect(registry.getWatchHealth().degraded).toBe(true);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
      expect(registry.get(name)?.sourcePath).toBe(other);
    });
  });

  it.each(['root', 'child'])('retires a missing case variant of a %s directory', async kind => {
    const { registry, root, base, file, watchers } = fixture();
    const directory = kind === 'root' ? root : path.join(root, 'child');
    if (kind === 'child') mkdirSync(directory);
    const variant = path.join(path.dirname(directory), path.basename(directory).toUpperCase());
    const manifest = path.join(directory, 'SKILL.md');
    renameSync(file, manifest);
    await registry.load();
    foldVolume();
    // Move via a third spelling so the same test works on either kind of volume.
    const moved = path.join(base, 'moved');
    renameSync(directory, moved);
    renameSync(moved, variant);
    const alternate = path.join(variant, 'SKILL.md');
    registry.registerSkillFileSync(alternate);
    expect(registry.get(name)?.sourcePath).toBe(alternate);
    renameSync(variant, moved);
    watchers.get(directory)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(registry.get(name)).toBeUndefined();
  });

  it('uses whole directory components across length-changing case folds', () => {
    const { registry, base } = fixture();
    const directory = path.join(base, 'İ');
    const variant = path.join(base, 'i\u0307');
    const file = path.join(variant, 'demo.skill.md');
    mkdirSync(variant);
    writeFileSync(file, SKILL_CONTENT);
    registry.registerSkillFileSync(file);
    foldVolume();
    const stat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) =>
      stat(p === directory ? variant : p, options)) as typeof stat);
    syncBuiltinESMExports();
    registry['unloadSkillsUnder'](directory, 'workspace');
    expect(registry.get(name)).toBeUndefined();
  });

  it.each(['refused', 'reload', 'rename', 'unload', 'distinct'])(
    'handles zero-inode case variants (%s)', async action => {
      const { registry, root, file, base } = fixture();
      const other = path.join(root, 'Demo.skill.md');
      foldVolume();
      const stat = fs.lstatSync;
      // The old spelling continues to resolve after a case-only rename.
      let alias = false;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) => {
        const info = stat(alias && p === file ? other : p, options);
        if (info && (p === file || p === other)) info.ino = typeof info.ino === 'bigint' ? 0n : 0;
        return info;
      }) as typeof stat);
      syncBuiltinESMExports();
      const original = registry.registerSkillFileSync(file);
      if (action === 'distinct' && !fs.existsSync(other)) {
        writeFileSync(other, SKILL_CONTENT);
        registry.registerSkillFileSync(other);
        writeFileSync(other, blocked);
        registry.registerSkillFileSync(other);
        expect(registry.get(name)).toBe(original);
        // Once only one entry remains, a second spelling is ambiguous again.
        renameSync(other, path.join(base, 'second'));
      }
      renameSync(file, path.join(base, 'pending'));
      renameSync(path.join(base, 'pending'), other);
      alias = true;
      const exists = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation(p => exists(p === file ? other : p));
      const current = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((p, options) =>
        current(p === file ? other : p, options)) as typeof current);
      syncBuiltinESMExports();
      if (action === 'rename') writeFileSync(other, SKILL_CONTENT.replace(name, 'fresh'));
      if (action === 'refused' || action === 'distinct') writeFileSync(other, blocked);
      registry.registerSkillFileSync(other);
      if (action === 'rename') expect(registry.get('fresh')?.sourcePath).toBe(other);
      if (action === 'reload' || action === 'unload') {
        expect(registry.get(name)?.sourcePath).toBe(other);
        if (action === 'reload') {
          writeFileSync(other, blocked);
          expect(await registry.reload(name)).toBe(false);
        } else registry.unload(name);
      }
      expect(registry.get(name)).toBeUndefined();
    },
  );

  it('keeps a verified case rename during a scanner lock', async () => {
    const { registry, root, file, base } = fixture();
    const before = registry.registerSkillFileSync(file);
    const other = path.join(root, 'Demo.skill.md');
    renameSync(file, path.join(base, 'pending'));
    renameSync(path.join(base, 'pending'), other);
    foldVolume();
    vi.spyOn(scanner, 'scanFile').mockImplementationOnce(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    registry['rescanWatchedTiersSync']();
    expect(registry.getWatchHealth().degraded).toBe(true);
    expect(registry.get(name)).toBe(before);
  });

  it.each(['scan', 'publication'])('notifies the final uncached snapshot after %s', async phase => {
    const { registry, file } = fixture();
    registry['config'].cacheEnabled = false;
    const snapshots: boolean[] = [];
    const nested: Promise<void>[] = [];
    const change = () => {
      writeFileSync(file, blocked);
      nested.push(registry.load());
    };
    if (phase === 'scan') registry.once('skill:loaded', () => registry.once('skill:loaded', change));
    else registry.once('registry:reloaded', change);
    registry.on('registry:reloaded', () => snapshots.push(!!registry.get(name)));
    await Promise.all([registry.load(), registry.load(), registry.load()]);
    await Promise.all(nested);
    expect(nested).toHaveLength(1);
    expect(registry.get(name)).toBeUndefined();
    expect(snapshots).toEqual(phase === 'scan' ? [false] : [true, false]);
  });

  it.each(['earlier', 'later'])('watches a newly created %s tier in an uncached reconciliation', async order => {
    const { registry, root, managed, watchers } = fixture(true);
    registry['config'].cacheEnabled = false;
    if (order === 'later') renameSync(root, managed);
    const late = order === 'earlier' ? managed : root;
    const child = path.join(late, 'late');
    const manifest = path.join(child, 'SKILL.md');
    registry.once('skill:loaded', () => registry.once('skill:loaded', () => {
      mkdirSync(child, { recursive: true });
      writeFileSync(manifest, SKILL_CONTENT.replace(name, 'late'));
    }));
    await Promise.all([registry.load(), registry.load(), registry.load()]);
    expect(registry.get('late')?.sourcePath).toBe(manifest);
    expect(watchers.has(late)).toBe(true);
    expect(watchers.has(child)).toBe(true);
    renameSync(manifest, path.join(late, 'moved'));
    watchers.get(child)!.emit('event', 'rename', 'SKILL.md');
    await waitForSkillRemoval(registry, 'late');
    expect(registry.get('late')).toBeUndefined();
  });

  it.each(['duplicate', 'removed'])('tracks one case-variant watch incident (%s)', action => {
    const { registry, root, file, base } = fixture();
    const other = path.join(root, 'Demo.skill.md');
    foldVolume();
    const stat = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p, options) =>
      stat(p === other ? file : p, options)) as typeof stat);
    syncBuiltinESMExports();
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    registry['reportWatchError'](file, busy);
    if (action === 'duplicate') {
      registry['reportWatchError'](other, busy);
      expect(registry['watchErrors'].size).toBe(1);
    }
    renameSync(file, path.join(base, 'moved'));
    registry['clearFileIncidents'](other);
    expect(registry.getWatchHealth().degraded).toBe(false);
  });

  it.for(['refusal', 'fallback', 'removal'])(
    'separates distinct files under platform case folding (%s)', async (action, context) => {
      const { registry, root, file, base } = fixture();
      const other = path.join(root, 'Demo.skill.md');
      if (fs.existsSync(other)) context.skip('Requires two distinct case-sensitive entries');
      foldVolume();
      const original = registry.registerSkillFileSync(file);
      writeFileSync(other, action === 'fallback' ? SKILL_CONTENT : SKILL_CONTENT.replace(name, 'other'));
      registry.registerSkillFileSync(other);
      if (action === 'fallback') {
        expect(registry.get(name)?.sourcePath).toBe(other);
        registry.unload(name);
        expect(registry.get(name)).toBe(original);
      } else if (action === 'refusal') {
        writeFileSync(other, blocked);
        registry.registerSkillFileSync(other);
        expect(registry.get('other')).toBeUndefined();
        expect(registry.get(name)).toBe(original);
      } else {
        expect(registry.get(name)).toBe(original);
        renameSync(file, path.join(base, 'moved'));
        registry['rescanWatchedTiersSync']();
        expect(registry.get(name)).toBeUndefined();
        expect(registry.get('other')?.sourcePath).toBe(other);
      }
    },
  );

  it('keeps a distinct case-sensitive root when its sibling disappears', async context => {
    const { registry, root, file, base, watchers } = fixture();
    const sibling = path.join(base, 'Workspace');
    if (fs.existsSync(sibling)) context.skip('Requires two distinct case-sensitive directories');
    foldVolume();
    mkdirSync(sibling);
    const other = path.join(sibling, 'other.skill.md');
    writeFileSync(other, SKILL_CONTENT.replace(name, 'other'));
    await registry.load();
    registry.registerSkillFileSync(other);
    expect(registry.get(name)?.sourcePath).toBe(file);
    renameSync(root, path.join(base, 'moved'));
    watchers.get(root)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(registry.get(name)).toBeUndefined();
    expect(registry.get('other')?.sourcePath).toBe(other);
  });

  it('keeps a locked file when the directory lists a different case on a case-insensitive platform', async () => {
    const { registry, root, file, watchers } = fixture();
    await registry.load();
    const before = registry.get(name);
    expect(before).toBeDefined();
    watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    const listed = path.join(root, 'Demo.skill.md');
    renameSync(file, path.join(root, 'pending'));
    renameSync(path.join(root, 'pending'), listed);
    const spelling = paths.pathSpelling;
    vi.spyOn(paths, 'pathSpelling').mockImplementation(value => value === file ? listed : spelling(value));
    const read = fs.readFileSync;
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => {
      if (p === listed) throw busy;
      return read(p, opts);
    });
    syncBuiltinESMExports();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    expect(registry.get(name)).toBe(before);
    expect(errors).toHaveBeenCalledWith(listed, busy);
  });

  it('does not re-emit a loaded event on an unchanged rescan, but still scans the package', async () => {
    const { registry, root, file, watchers } = fixture();
    const loaded = vi.fn();
    await registry.load();
    registry.on('skill:loaded', loaded);
    watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    const firewall = vi.spyOn(scanner, 'scanSkillFirewall');
    expect(registry.get(name)?.sourcePath).toBe(file);
    expect(firewall).toHaveBeenCalledOnce();
    expect(loaded).not.toHaveBeenCalled();
  });

  it('rediscovers a root lost during degraded watching and forgets it on shutdown', async () => {
    const { registry, root, managed, watchers, base, file } = fixture(true);
    mkdirSync(managed);
    await registry.load();
    watchers.get(managed)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    renameSync(root, path.join(base, 'moved'));
    expect(registry.get(name)).toBeUndefined();
    expect(registry.getWatchHealth().degraded).toBe(false);
    mkdirSync(root);
    writeFileSync(file, SKILL_CONTENT);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
    expect(registry.get(name)?.sourcePath).toBe(file);
    watchers.get(root)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(registry['missingWatchRoots'].has(root)).toBe(true);
    registry.shutdown();
    expect(registry['missingWatchRoots'].size).toBe(0);
  });

  it.each(['root', 'child'])('reports inaccessible %s once per outage and reconciles readable siblings', async level => {
    const { registry, root, managed, watchers, file } = fixture(true);
    const child = path.join(root, 'child');
    mkdirSync(child);
    mkdirSync(managed);
    const manifest = path.join(child, 'SKILL.md');
    renameSync(file, manifest);
    const other = path.join(managed, 'other.skill.md');
    writeFileSync(other, SKILL_CONTENT.replace(name, 'other'));
    const reads = vi.spyOn(fsPromises, 'readFile');
    await registry.load();
    await Promise.allSettled(reads.mock.results.map(call => call.value));
    await delay(0);
    const before = registry.get(name);
    expect(before).toBeDefined();
    watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    const locked = level === 'root' ? root : child;
    const error = Object.assign(new Error('denied'), { code: 'EACCES' });
    const errors = vi.fn();
    const loaded = vi.fn();
    registry.on('skill:error', errors);
    registry.on('skill:loaded', loaded);
    const readdir = fs.readdirSync;
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir, options) => {
      if (dir === locked) throw error;
      return readdir(dir, options);
    });
    syncBuiltinESMExports();
    expect(registry.get(name)).toBe(before);
    expect(errors).toHaveBeenCalledWith(locked, error);
    expect(errors).toHaveBeenCalledOnce();
    expect(loaded).not.toHaveBeenCalled();
    writeFileSync(other, SKILL_CONTENT.replace(name, 'other') + 'updated');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
    expect(registry.get('other')?.content.rawMarkdown).toContain('updated');
    expect(errors).toHaveBeenCalledOnce();
    expect(loaded).toHaveBeenCalledOnce();
  });

  it('removes a deleted skill under a home path with a trailing separator', async () => {
    const { base } = fixture();
    vi.stubEnv('HOME', base);
    vi.stubEnv('USERPROFILE', base);
    try {
      const registry = new SkillRegistry({
        workspacePath: '', managedPath: '~/workspace/', bundledPath: '', watchEnabled: false,
      });
      registries.push(registry);
      await registry.load();
      const file = registry.get(name)!.sourcePath;
      renameSync(file, path.join(base, 'moved'));
      registry['rescanWatchedTiersSync']();
      expect(registry.get(name)).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });

  it('reports a synchronous watcher EPERM when stat cannot confirm removal', async () => {
    const { root, file } = fixture();
    const error = Object.assign(new Error('watch EPERM'), { code: 'EPERM' });
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: true,
      watchFn: () => {
        vi.spyOn(fs, 'statSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('stat EACCES'), { code: 'EACCES' });
        });
        syncBuiltinESMExports();
        throw error;
      },
    });
    registries.push(registry);
    const errors = vi.fn();
    registry.on('skill:error', errors);
    await registry.load();
    expect(fs.statSync).toHaveBeenCalledWith(root);
    expect(errors).toHaveBeenCalledWith(root, error);
    expect(registry.getWatchHealth().degraded).toBe(true);
    expect(registry.list().map(skill => skill.sourcePath)).toEqual([file]);
  });

  it.each(['EPERM', 'ENOENT', 'rename'])('rediscovers a recreated root after %s', async code => {
    const { registry, root, managed, watchers, base } = fixture(true);
    mkdirSync(managed);
    await registry.load();
    expect(registry.get(name)).toBeDefined();
    renameSync(root, path.join(base, 'moved'));
    const watcher = watchers.get(root)!;
    if (code === 'rename') watcher.emit('event', 'rename', null);
    else watcher.emit('error', Object.assign(new Error(code), { code }));
    expect(registry.get(name)).toBeUndefined();
    mkdirSync(root);
    const fresh = path.join(root, 'fresh.skill.md');
    writeFileSync(fresh, SKILL_CONTENT.replace(name, 'fresh'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 250);
    expect(registry.get('fresh')?.sourcePath).toBe(fresh);
    expect(registry.getWatchHealth()).toEqual({ watcherCount: 2, degraded: false, reason: null });
    expect(watchers.get(root)).not.toBe(watcher);
  });

  it.each(['EACCES', 'EPERM'])('keeps the child when statSync throws %s', async code => {
    const { root, file, registry, watchers } = fixture();
    const child = path.join(root, 'child');
    mkdirSync(child);
    renameSync(file, path.join(child, 'SKILL.md'));
    const read = vi.spyOn(fsPromises, 'readFile');
    await registry.load();
    await Promise.allSettled(read.mock.results.map(call => call.value));
    await waitForSkill(registry, name);
    expect(registry.get(name)).toBeDefined();
    const errors = vi.fn();
    const unloaded = vi.fn();
    registry.on('skill:error', errors);
    registry.on('skill:unloaded', unloaded);
    const error = Object.assign(new Error(code), { code });
    const realStat = fs.statSync;
    const stat = vi.spyOn(fs, 'statSync').mockImplementation((dir, options) => {
      if (dir === child) throw error;
      return realStat(dir, options);
    });
    syncBuiltinESMExports();
    watchers.get(child)!.emit('event', 'change', 'SKILL.md');
    expect(stat).toHaveBeenCalledWith(child);
    if (code === 'EPERM') expect(stat.mock.calls.filter(([dir]) => dir === child)).toHaveLength(2);
    expect(errors).toHaveBeenCalledWith(child, error);
    expect(registry.getWatchHealth().degraded).toBe(true);
    expect(unloaded).not.toHaveBeenCalled();
    expect(registry.get(name)).toBeDefined();
  });

  it.each(['EACCES', 'EPERM', 'EBUSY'])('preserves the previous file during a %s rescan failure', async code => {
    const { registry, root, file, watchers } = fixture();
    await registry.load();
    const before = registry.get(name);
    expect(before).toBeDefined();
    const errors = vi.fn();
    registry.on('skill:error', errors);
    watchers.get(root)!.emit('error', Object.assign(new Error('quota'), { code: 'EMFILE' }));
    const resume = registry.pauseWatching();
    try {
      const error = Object.assign(new Error(code), { code });
      if (code === 'EBUSY') vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw error; });
      else vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => { throw error; });
      syncBuiltinESMExports();
      expect(registry.get(name)).toBe(before);
      expect(errors).toHaveBeenCalledWith(code === 'EBUSY' ? file : root, error);
      expect(registry.getWatchHealth().degraded).toBe(true);
    } finally { resume(); }
  });
});

describe('SkillRegistry watcher directory races', () => {
  it('watches the root and each first-level directory with error handlers', async () => {
    const skillsRoot = fsRealpathForTmp(mkdtempSync(path.join(osTmpdirForTests(), 'r32-skills-watch-')));
    tempRoots.push(skillsRoot);
    mkdirSync(path.join(skillsRoot, 'existing-skill'));

    const registry = new SkillRegistry({
      workspacePath: skillsRoot,
      managedPath: '',
      bundledPath: '',
      watchEnabled: true,
    });
    registries.push(registry);

    await registry.load();
    requireSkillWatchers(registry, 2, 'root + first-level skill directory after load');

    const watchers = [
      ...(registry as unknown as { watchers: Map<string, FSWatcher> }).watchers.values(),
    ];
    expect(watchers).toHaveLength(2);
    for (const watcher of watchers) {
      expect(watcher.listenerCount('error')).toBeGreaterThan(0);
    }

    const missingDirectory = Object.assign(new Error('transient directory disappeared'), {
      code: 'ENOENT',
    });
    for (const watcher of watchers) {
      expect(() => watcher.emit('error', missingDirectory)).not.toThrow();
    }
  });

  it.each([
    ['child', true], ['root', true], ['child', false], ['root', false],
  ] as const)('handles Windows EPERM on the %s watcher (removed: %s)', async (level, removed) => {
    const base = mkdtempSync(path.join(osTmpdirForTests(), 'skills-perm-'));
    tempRoots.push(base);
    const root = path.join(base, 'skills');
    const child = path.join(root, 'watcher-survivor');
    mkdirSync(child, { recursive: true });
    writeFileSync(path.join(child, 'SKILL.md'), SKILL_CONTENT);
    const watchers: EventEmitter[] = [];
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: true,
      watchFn: (() => {
        const watcher = Object.assign(new EventEmitter(), { close(this: EventEmitter) { this.emit('close'); } });
        watchers.push(watcher);
        return watcher;
      }) as unknown as typeof import('node:fs').watch,
    });
    registries.push(registry);
    // Watching queues extra reads; Windows refuses to rename a directory while one is open.
    const read = vi.spyOn(fsPromises, 'readFile');
    try {
      await registry.load();
      await Promise.allSettled(read.mock.results.map(call => call.value));
    } finally { read.mockRestore(); }
    await delay(0);
    await waitForSkill(registry, 'watcher-survivor');
    expect(registry.get('watcher-survivor')).toBeDefined();
    const errors = vi.fn();
    const unloaded = vi.fn();
    registry.on('skill:error', errors);
    registry.on('skill:unloaded', unloaded);
    const directory = level === 'root' ? root : child;
    if (removed) renameSync(directory, path.join(base, 'removed'));
    const error = Object.assign(new Error('watch EPERM'), { code: 'EPERM' });
    watchers[level === 'root' ? 0 : 1]!.emit('error', error);
    expect(unloaded).toHaveBeenCalledTimes(removed ? 1 : 0);
    expect(registry.getWatchHealth()).toEqual({
      watcherCount: level === 'root' ? 0 : 1,
      degraded: !removed,
      reason: removed ? null : error.message,
    });
    if (removed) {
      expect(errors).not.toHaveBeenCalled();
      expect(registry.get('watcher-survivor')).toBeUndefined();
    } else {
      expect(errors).toHaveBeenCalledWith(directory, error);
    }
  });

  it.each([
    ['load', ''], ['registerSkillFile', ''], ['load', 'child'], ['registerSkillFile', 'child'],
  ] as const)(
    'never registers a file removed after the read in %s (%s)', async (entry, subdir) => {
      const root = mkdtempSync(path.join(osTmpdirForTests(), 'skills-missing-'));
      tempRoots.push(root);
      if (subdir) mkdirSync(path.join(root, subdir));
      const file = path.join(root, subdir, 'SKILL.md');
      writeFileSync(file, SKILL_CONTENT);
      const registry = new SkillRegistry({
        workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false,
      });
      registries.push(registry);
      const loaded = vi.fn();
      registry.on('skill:loaded', loaded);
      const read = vi.spyOn(fsPromises, 'readFile').mockImplementationOnce(async () => {
        renameSync(file, path.join(root, 'removed'));
        return SKILL_CONTENT;
      });
      try {
        await (entry === 'load' ? registry.load() : registry.registerSkillFile(file));
        expect(read).toHaveBeenCalledOnce();
        expect(read).toHaveBeenCalledWith(file, 'utf-8');
        expect(loaded).not.toHaveBeenCalled();
        expect(registry.get('watcher-survivor')).toBeUndefined();
      } finally { read.mockRestore(); }
    },
  );

  it('rejects a stale read even when only the frontmatter changed', async () => {
    const root = mkdtempSync(path.join(osTmpdirForTests(), 'skills-replaced-'));
    tempRoots.push(root);
    const file = path.join(root, 'SKILL.md');
    writeFileSync(file, SKILL_CONTENT);
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false,
    });
    registries.push(registry);
    const read = vi.spyOn(fsPromises, 'readFile').mockResolvedValueOnce(
      SKILL_CONTENT.replace('watcher-survivor', 'stale-name'),
    );
    try {
      await registry.registerSkillFile(file);
      expect(registry.get('stale-name')).toBeUndefined();
      await registry.registerSkillFile(file);
      expect(registry.get('watcher-survivor')).toBeDefined();
    } finally { read.mockRestore(); }
  });

  it('rejects a manifest replaced only during the directory firewall scan', () => {
    const root = mkdtempSync(path.join(osTmpdirForTests(), 'skills-firewall-'));
    tempRoots.push(root);
    const child = path.join(root, 'child');
    mkdirSync(child);
    const file = path.join(child, 'SKILL.md');
    writeFileSync(file, SKILL_CONTENT);
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false,
    });
    registries.push(registry);
    const firewall = scanner.scanSkillFirewall;
    const spy = vi.spyOn(scanner, 'scanSkillFirewall').mockImplementationOnce((target, options) => {
      writeFileSync(file, SKILL_CONTENT.replace('watcher-survivor', 'replacement'));
      try { return firewall(target, options); }
      finally { writeFileSync(file, SKILL_CONTENT); }
    });
    try {
      registry.registerSkillFileSync(file);
      expect(spy).toHaveBeenCalledOnce();
      expect(registry.get('watcher-survivor')).toBeUndefined();
    } finally { spy.mockRestore(); }
  });

  it('does not re-register a removed skill when a previous read completes late', async () => {
    const root = mkdtempSync(path.join(osTmpdirForTests(), 'skills-late-'));
    tempRoots.push(root);
    const file = path.join(root, 'SKILL.md');
    writeFileSync(file, SKILL_CONTENT);
    const registry = new SkillRegistry({
      workspacePath: root, managedPath: '', bundledPath: '', watchEnabled: false,
    });
    registries.push(registry);
    await registry.load();
    expect(registry.get('watcher-survivor')).toBeDefined();
    const read = vi.spyOn(fsPromises, 'readFile').mockResolvedValueOnce(SKILL_CONTENT);
    try {
      const reloading = registry.reload('watcher-survivor');
      expect(read).toHaveBeenCalledOnce();
      renameSync(file, path.join(root, 'removed'));
      registry.unload('watcher-survivor');
      await reloading;
      expect(registry.get('watcher-survivor')).toBeUndefined();
    } finally { read.mockRestore(); }
  });

  it('survives transient first-level directories and still loads a later skill', async () => {
    const skillsRoot = fsRealpathForTmp(mkdtempSync(path.join(osTmpdirForTests(), 'r32-skills-watch-')));
    tempRoots.push(skillsRoot);

    const registry = new SkillRegistry({
      workspacePath: skillsRoot,
      managedPath: '',
      bundledPath: '',
      watchEnabled: true,
    });
    registries.push(registry);

    const uncaughtExceptions: unknown[] = [];
    const recordUncaughtException = (error: unknown): void => {
      uncaughtExceptions.push(error);
    };
    process.prependListener('uncaughtException', recordUncaughtException);

    try {
      await registry.load();
      requireSkillWatchers(registry, 1, 'empty skills root after load');

      for (let index = 0; index < 50; index += 1) {
        const transientDir = path.join(skillsRoot, `transient-${index}`);
        mkdirSync(transientDir);
        rmSync(transientDir, { recursive: true });
      }

      await delay(300);
      expect(uncaughtExceptions).toEqual([]);

      const survivingSkillDir = path.join(skillsRoot, 'watcher-survivor');
      mkdirSync(survivingSkillDir);
      writeFileSync(path.join(survivingSkillDir, 'SKILL.md'), SKILL_CONTENT);

      await waitForSkill(registry, 'watcher-survivor');
      expect(registry.get('watcher-survivor')).toBeDefined();
      await waitForWatcherCount(registry, 2);
      requireSkillWatchers(registry, 2, 'after surviving skill appeared');
      expect(uncaughtExceptions).toEqual([]);

      rmSync(survivingSkillDir, { recursive: true });
      await waitForWatcherCount(registry, 1);
      await waitForSkillRemoval(registry, 'watcher-survivor');
      expect(watcherCount(registry)).toBe(1);
      expect(registry.get('watcher-survivor')).toBeUndefined();
      expect(uncaughtExceptions).toEqual([]);
    } finally {
      registry.shutdown();
      process.off('uncaughtException', recordUncaughtException);
    }
  });
});
