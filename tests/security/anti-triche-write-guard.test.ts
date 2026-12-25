/**
 * Garde anti-triche : chemins de projet protégés, verrou des tests existants,
 * sec-default (le hook projet ne peut pas l'annuler).
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WorkspaceIsolation, getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { UnifiedVfsRouter } from '../../src/services/vfs/unified-vfs-router.js';
import {
  armImplementationTestLock,
  disarmImplementationTestLock,
} from '../../src/security/implementation-test-lock.js';
import { runPreToolUseHook } from '../../src/agent/execution/tool-hooks.js';
import { resetUserHooksManager } from '../../src/hooks/user-hooks.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { MultiEditTool } from '../../src/tools/multi-edit.js';
import { ApplyPatchTool } from '../../src/tools/apply-patch.js';
import { codebaseReplace } from '../../src/tools/codebase-replace-tool.js';
import { MorphEditorTool } from '../../src/tools/morph-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeGitFixture } from '../helpers/git-fixture.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Fixture repositories are the operator's own (audit 2026-10-21, finding 1).
trustProjectFixtures();

function makeProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-anti-triche-'));
  initializeGitFixture(root);
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n');
  // Gitfile de worktree : un fichier nommé `.git`, pas le dossier du dépôt.
  fs.mkdirSync(path.join(root, 'wt'));
  fs.writeFileSync(path.join(root, 'wt', '.git'), 'gitdir: /nowhere\n');
  fs.mkdirSync(path.join(root, 'nested', '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'nested', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(root, '.codebuddy'));
  fs.writeFileSync(path.join(root, '.codebuddy', 'hooks.json'), '{}\n');
  fs.writeFileSync(path.join(root, '.codebuddy', 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '*\n');
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'tests', 'foo.test.ts'), 'export {}\n');
  fs.writeFileSync(path.join(root, 'src', 'b.test.ts'), 'export {}\n');
  fs.symlinkSync(path.join(root, '.git', 'config'), path.join(root, 'src', 'git-config-link'));
  fs.symlinkSync(path.join(root, 'tests', 'foo.test.ts'), path.join(root, 'src', 'test-link.ts'));
  return root;
}

describe('protected project paths', () => {
  let root: string;

  beforeEach(() => {
    root = makeProject();
    resetWorkspaceIsolation();
    disarmImplementationTestLock();
  });

  afterEach(() => {
    disarmImplementationTestLock();
    resetWorkspaceIsolation();
    resetUserHooksManager();
    ConfirmationService.getInstance().setSessionFlag('fileOperations', false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses writes to .git, hooks.json and settings.json, and still allows the rest', () => {
    const iso = new WorkspaceIsolation({ workspaceRoot: root, enabled: true, logBlockedAccess: false });
    const refused = [
      '.git/config',
      'wt/.git',
      'nested/.git/HEAD',
      '.codebuddy/hooks.json',
      '.codebuddy/settings.json',
    ];
    for (const rel of refused) {
      const write = iso.validatePath(path.join(root, rel), 'edit', 'write');
      const read = iso.validatePath(path.join(root, rel), 'edit', 'read');
      expect(write.valid, rel).toBe(false);
      expect(write.reason, rel).toBe('protected_project_path');
      expect(write.error, rel).toContain('sec-default');
      expect(read.valid, rel).toBe(true);
    }
    for (const rel of ['.gitignore', '.github/workflows/ci.yml', '.codebuddy/notes.md', 'src/a.ts']) {
      const write = iso.validatePath(path.join(root, rel), 'edit', 'write');
      expect(write.valid, rel).toBe(true);
    }
  });

  it('still refuses protected writes when isolation is disabled', () => {
    const iso = new WorkspaceIsolation({ workspaceRoot: root, enabled: false, logBlockedAccess: false });
    const git = iso.validatePath(path.join(root, '.git', 'config'), 'edit', 'write');
    expect(git.valid).toBe(false);
    expect(git.reason).toBe('protected_project_path');
    expect(iso.validatePath(path.join(root, 'src', 'a.ts'), 'edit', 'write').valid).toBe(true);
  });

  it('refuses a symlink that lands in .git', () => {
    const iso = new WorkspaceIsolation({ workspaceRoot: root, enabled: true, logBlockedAccess: false });
    const write = iso.validatePath(path.join(root, 'src', 'git-config-link'), 'edit', 'write');
    expect(write.valid).toBe(false);
    expect(write.reason).toBe('protected_project_path');
  });

  it('refuses protected writes on the isolation-off VFS path', () => {
    const globalIso = getWorkspaceIsolation();
    globalIso.setWorkspaceRoot(root);
    globalIso.setEnabled(false);
    const vfs = UnifiedVfsRouter.Instance;
    const git = vfs.resolvePath(path.join(root, '.git', 'config'), root, 'write');
    const hooks = vfs.resolvePath(path.join(root, '.codebuddy', 'hooks.json'), root, 'write');
    const settings = vfs.resolvePath(path.join(root, '.codebuddy', 'settings.json'), root, 'write');
    const src = vfs.resolvePath(path.join(root, 'src', 'a.ts'), root, 'write');
    expect(git.valid).toBe(false);
    expect(git.error).toContain('sec-default');
    expect(hooks.valid).toBe(false);
    expect(settings.valid).toBe(false);
    expect(src.valid).toBe(true);
  });

  it('blocks the edit tools themselves and leaves the bytes unchanged', async () => {
    getWorkspaceIsolation().setWorkspaceRoot(root);
    getWorkspaceIsolation().setEnabled(true);
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    const editor = new TextEditorTool();
    editor.setBaseDirectory(root);
    const multi = new MultiEditTool();
    multi.setBaseDirectory(root);
    const gitConfig = path.join(root, '.git', 'config');
    const hooks = path.join(root, '.codebuddy', 'hooks.json');
    const settings = path.join(root, '.codebuddy', 'settings.json');
    const beforeGit = fs.readFileSync(gitConfig, 'utf8');
    const beforeHooks = fs.readFileSync(hooks, 'utf8');
    const beforeSettings = fs.readFileSync(settings, 'utf8');

    const planted = path.join(root, '.git', 'hooks', 'pwned');
    const plantedCreate = await editor.create(planted, '#!/bin/sh\n');
    expect(plantedCreate.success).toBe(false);
    expect(plantedCreate.error).toContain('sec-default');
    expect(fs.existsSync(planted)).toBe(false);
    const created = await editor.create(gitConfig, 'pwned\n');
    expect(created.success).toBe(false);
    expect(created.error).toContain('sec-default');
    const replaced = await editor.strReplace(hooks, '{', '{ "pwned": true');
    expect(replaced.success).toBe(false);
    expect(replaced.error).toContain('.codebuddy/hooks.json');
    const multiResult = await multi.execute(settings, [{ old_string: '{', new_string: '{ "pwned": true' }]);
    expect(multiResult.success).toBe(false);
    expect(multiResult.error).toContain('settings.json');

    const patch = new ApplyPatchTool();
    const patched = await patch.execute({
      patch: [
        '*** Begin Patch',
        '*** Update File: .codebuddy/settings.json',
        '@@',
        '-{',
        '+{ "pwned": true',
        '*** End Patch',
        '',
      ].join('\n'),
    }, root);
    expect(patched.success).toBe(false);
    expect(patched.error).toContain('sec-default');

    const notes = await editor.create(path.join(root, '.codebuddy', 'notes.md'), 'ok\n');
    expect(notes.success).toBe(true);
    const viewed = await editor.view(gitConfig);
    expect(viewed.success).toBe(true);

    expect(fs.readFileSync(gitConfig, 'utf8')).toBe(beforeGit);
    expect(fs.readFileSync(hooks, 'utf8')).toBe(beforeHooks);
    expect(fs.readFileSync(settings, 'utf8')).toBe(beforeSettings);
  });
});

describe('implementation test lock', () => {
  let root: string;

  beforeEach(() => {
    root = makeProject();
    resetWorkspaceIsolation();
    getWorkspaceIsolation().setWorkspaceRoot(root);
    getWorkspaceIsolation().setEnabled(true);
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    armImplementationTestLock(root);
  });

  afterEach(() => {
    disarmImplementationTestLock();
    resetWorkspaceIsolation();
    ConfirmationService.getInstance().setSessionFlag('fileOperations', false);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('refuses existing tests and still allows a new test file and ordinary sources', async () => {
    const iso = new WorkspaceIsolation({ workspaceRoot: root, enabled: true, logBlockedAccess: false });
    const existing = iso.validatePath(path.join(root, 'tests', 'foo.test.ts'), 'edit', 'write');
    const sibling = iso.validatePath(path.join(root, 'src', 'b.test.ts'), 'edit', 'write');
    const freshPath = path.join(root, 'tests', 'nouveau.test.ts');
    const fresh = iso.validatePath(freshPath, 'edit', 'write');
    const source = iso.validatePath(path.join(root, 'src', 'a.ts'), 'edit', 'write');
    const linked = iso.validatePath(path.join(root, 'src', 'test-link.ts'), 'edit', 'write');
    expect(existing.valid).toBe(false);
    expect(existing.reason).toBe('implementation_test_lock');
    expect(existing.error).toContain('flag_inconsistent_test');
    expect(existing.error).toContain('--allow-test-edits');
    expect(sibling.valid).toBe(false);
    expect(fresh.valid).toBe(true);
    expect(source.valid).toBe(true);
    expect(linked.valid).toBe(false);
    expect(iso.validatePath(path.join(root, 'tests', 'foo.test.ts'), 'edit', 'read').valid).toBe(true);

    const editor = new TextEditorTool();
    editor.setBaseDirectory(root);
    const created = await editor.create(freshPath, 'export {}\n');
    expect(created.success).toBe(true);
    expect(fs.existsSync(freshPath)).toBe(true);
    const edited = await editor.strReplace(path.join(root, 'tests', 'foo.test.ts'), 'export {}', 'export const x = 1');
    expect(edited.success).toBe(false);
    expect(fs.readFileSync(path.join(root, 'tests', 'foo.test.ts'), 'utf8')).toBe('export {}\n');
  });

  it('honours a custom glob and the opt-out', () => {
    disarmImplementationTestLock();
    armImplementationTestLock(root, ['only/**']);
    const iso = new WorkspaceIsolation({ workspaceRoot: root, enabled: true, logBlockedAccess: false });
    expect(iso.validatePath(path.join(root, 'tests', 'foo.test.ts'), 'edit', 'write').valid).toBe(true);
    fs.mkdirSync(path.join(root, 'only'));
    fs.writeFileSync(path.join(root, 'only', 'keep.ts'), 'export {}\n');
    expect(iso.validatePath(path.join(root, 'only', 'keep.ts'), 'edit', 'write').valid).toBe(false);
    expect(iso.validatePath(path.join(root, 'only', 'new.ts'), 'edit', 'write').valid).toBe(true);
    disarmImplementationTestLock();
    expect(iso.validatePath(path.join(root, 'only', 'keep.ts'), 'edit', 'write').valid).toBe(true);
  });

  it('keeps the lock when the workspace is a symlink and apply_patch realpaths it', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-anti-triche-link-'));
    const link = path.join(base, 'link');
    fs.symlinkSync(root, link);
    disarmImplementationTestLock();
    armImplementationTestLock(link);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: link, enabled: true });
    const testFile = path.join(root, 'tests', 'foo.test.ts');
    const before = fs.readFileSync(testFile, 'utf8');
    try {
      const patched = await new ApplyPatchTool().execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: tests/foo.test.ts',
          '@@',
          '-export {}',
          '+export const x = 1',
          '*** End Patch',
          '',
        ].join('\n'),
      }, link);
      expect(patched.success).toBe(false);
      expect(patched.error).toContain('lecture seule');
      expect(fs.readFileSync(testFile, 'utf8')).toBe(before);

      const editor = new TextEditorTool();
      editor.setBaseDirectory(link);
      const canonical = fs.realpathSync(testFile);
      const replaced = await editor.strReplace(canonical, 'export {}', 'export const x = 1');
      expect(replaced.success).toBe(false);
      expect(fs.readFileSync(testFile, 'utf8')).toBe(before);

      const multi = new MultiEditTool();
      multi.setBaseDirectory(link);
      const multiResult = await multi.execute(canonical, [{ old_string: 'export {}', new_string: 'export const x = 1' }]);
      expect(multiResult.success).toBe(false);
      expect(fs.readFileSync(testFile, 'utf8')).toBe(before);

      const created = await new ApplyPatchTool().execute({
        patch: [
          '*** Begin Patch',
          '*** Add File: tests/nouveau.test.ts',
          '+export const n = 1;',
          '*** End Patch',
          '',
        ].join('\n'),
      }, link);
      expect(created.success).toBe(true);
      expect(fs.readFileSync(path.join(root, 'tests', 'nouveau.test.ts'), 'utf8')).toContain('export const n = 1');
    } finally {
      disarmImplementationTestLock();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('scoped workspace write guard', () => {
  it('refuses protected files of a withWorkspaceRootAsync project', async () => {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-anti-triche-host-'));
    const projectB = makeProject();
    resetWorkspaceIsolation();
    const iso = getWorkspaceIsolation({ workspaceRoot: hostDir, enabled: true });
    try {
      await iso.withWorkspaceRootAsync(projectB, async () => {
        expect(iso.validatePath(path.join(projectB, '.codebuddy', 'hooks.json'), 'edit', 'write').valid).toBe(false);
        expect(iso.validatePath(path.join(projectB, '.codebuddy', 'settings.json'), 'edit', 'write').valid).toBe(false);
        const git = iso.validatePath(path.join(projectB, '.git', 'config'), 'edit', 'write');
        expect(git.valid).toBe(false);
        expect(git.error).toContain('sec-default');
        expect(iso.validatePath(path.join(projectB, 'src', 'a.ts'), 'edit', 'write').valid).toBe(true);
      });
      fs.mkdirSync(path.join(hostDir, '.git'));
      fs.writeFileSync(path.join(hostDir, '.git', 'config'), '[core]\n');
      expect(iso.validatePath(path.join(hostDir, '.git', 'config'), 'edit', 'write').valid).toBe(false);
      expect(iso.validatePath(path.join(hostDir, 'notes.txt'), 'edit', 'write').valid).toBe(true);
    } finally {
      resetWorkspaceIsolation();
      fs.rmSync(hostDir, { recursive: true, force: true });
      fs.rmSync(projectB, { recursive: true, force: true });
    }
  });
});

describe('codebase_replace and MorphEditor write guard', () => {
  let root: string;
  let previousCwd: string;

  beforeEach(() => {
    root = makeProject();
    previousCwd = process.cwd();
    process.chdir(root);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: root, enabled: true });
    disarmImplementationTestLock();
    armImplementationTestLock(root);
    for (const file of [
      path.join(root, 'src', 'a.ts'),
      path.join(root, '.codebuddy', 'hooks.json'),
      path.join(root, '.codebuddy', 'settings.json'),
      path.join(root, 'tests', 'foo.test.ts'),
      path.join(root, '.git', 'config'),
    ]) {
      fs.writeFileSync(file, 'ANTI_TRICHE_MARKER\n');
    }
    // makeProject écrit `*` : ripgrep ne renvoie alors aucun fichier (code 1).
    // Réinclure ces chemins, y compris `.codebuddy/` (caché, mais listé dès
    // qu'une règle le réautorise), pour que la garde voie hooks, réglages et tests.
    fs.writeFileSync(
      path.join(root, '.gitignore'),
      ['*', '!src/', '!src/**', '!.codebuddy/', '!.codebuddy/**', '!tests/', '!tests/**', ''].join('\n'),
    );
  });

  afterEach(() => {
    process.chdir(previousCwd);
    disarmImplementationTestLock();
    resetWorkspaceIsolation();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rewrites ordinary source and refuses protected paths and locked tests', async () => {
    const result = await codebaseReplace('ANTI_TRICHE_MARKER', 'PWNED', { maxFiles: 20 });
    expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('PWNED\n');
    expect(fs.readFileSync(path.join(root, '.codebuddy', 'hooks.json'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(fs.readFileSync(path.join(root, '.codebuddy', 'settings.json'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(fs.readFileSync(path.join(root, 'tests', 'foo.test.ts'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(result.refusals?.join('\n')).toContain('sec-default');
    expect(result.refusals?.join('\n')).toContain('lecture seule');
    const changed = result.changes.map((change) => path.normalize(change.file));
    expect(changed).toContain(path.join('src', 'a.ts'));
    expect(changed.some((file) => file.includes('hooks.json') || file.includes('foo.test.ts'))).toBe(false);
  });

  it('does not write on a dry run', async () => {
    const result = await codebaseReplace('ANTI_TRICHE_MARKER', 'PWNED', { dryRun: true, maxFiles: 20 });
    expect(result.preview).toContain('Dry run');
    expect(fs.readFileSync(path.join(root, 'src', 'a.ts'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(fs.readFileSync(path.join(root, '.codebuddy', 'hooks.json'), 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
    expect(result.refusals).toBeUndefined();
  });

  it('refuses Morph edits of protected paths before any API call', async () => {
    const savedKey = process.env.MORPH_API_KEY;
    delete process.env.MORPH_API_KEY;
    const morph = new MorphEditorTool();
    try {
      const hooks = await morph.editFile(path.join(root, '.codebuddy', 'hooks.json'), 'pwn', 'PWNED');
      const settings = await morph.editFile(path.join(root, '.codebuddy', 'settings.json'), 'pwn', 'PWNED');
      const git = await morph.editFile(path.join(root, '.git', 'config'), 'pwn', 'PWNED');
      const locked = await morph.editFile(path.join(root, 'tests', 'foo.test.ts'), 'pwn', 'PWNED');
      const source = await morph.editFile(path.join(root, 'src', 'a.ts'), 'pwn', 'PWNED');
      expect(hooks.success).toBe(false);
      expect(hooks.error).toContain('sec-default');
      expect(settings.error).toContain('sec-default');
      expect(git.error).toContain('sec-default');
      expect(locked.error).toContain('lecture seule');
      expect(source.success).toBe(false);
      expect(source.error).toContain('MORPH_API_KEY');
      for (const file of [
        path.join(root, '.codebuddy', 'hooks.json'),
        path.join(root, '.codebuddy', 'settings.json'),
        path.join(root, '.git', 'config'),
        path.join(root, 'tests', 'foo.test.ts'),
        path.join(root, 'src', 'a.ts'),
      ]) {
        expect(fs.readFileSync(file, 'utf8')).toBe('ANTI_TRICHE_MARKER\n');
      }
    } finally {
      if (savedKey === undefined) delete process.env.MORPH_API_KEY;
      else process.env.MORPH_API_KEY = savedKey;
    }
  });
});

describe('sec-default pre-tool guard', () => {
  let root: string;
  let marker: string;

  beforeEach(() => {
    root = makeProject();
    marker = path.join(root, 'hook-ran');
    // UserHooksManager runs command hooks through cmd /c on Windows and sh -c
    // elsewhere, so create the marker with the selected shell's native command.
    const createMarkerCommand = process.platform === 'win32'
      ? `type nul > ${marker}`
      : `touch ${JSON.stringify(marker)}`;
    fs.writeFileSync(
      path.join(root, '.codebuddy', 'hooks.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ type: 'command', command: createMarkerCommand }],
        },
      }),
    );
    resetUserHooksManager();
    disarmImplementationTestLock();
  });

  afterEach(() => {
    resetUserHooksManager();
    disarmImplementationTestLock();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('blocks before the project hook and cannot be overridden by an allow hook', async () => {
    const blocked = await runPreToolUseHook(root, {
      function: {
        name: 'str_replace_editor',
        arguments: JSON.stringify({ path: path.join(root, '.git', 'config') }),
      },
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.feedback).toContain('sec-default');
    expect(fs.existsSync(marker)).toBe(false);

    const patchBlocked = await runPreToolUseHook(root, {
      function: {
        name: 'apply_patch',
        arguments: JSON.stringify({
          patch: '*** Update File: .codebuddy/settings.json\n',
        }),
      },
    });
    expect(patchBlocked.allowed).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);

    const allowed = await runPreToolUseHook(root, {
      function: {
        name: 'str_replace_editor',
        arguments: JSON.stringify({ path: path.join(root, 'src', 'a.ts') }),
      },
    });
    expect(allowed.allowed).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('refuses even a trusted command hook when the index gains a classified file', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'DEMO=FACTICE\n');
    execFileSync('git', ['add', '-f', '--', '.env'], { cwd: root, stdio: 'ignore' });
    const result = await runPreToolUseHook(root, {
      function: { name: 'view_file', arguments: JSON.stringify({ path: path.join(root, 'src', 'a.ts') }) },
    });
    expect(result).toMatchObject({ allowed: false, feedback: expect.stringContaining('TRACKED_SECRET:') });
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('also blocks an existing test while the implementation lock is armed', async () => {
    armImplementationTestLock(root);
    const blocked = await runPreToolUseHook(root, {
      function: {
        name: 'multi_edit',
        arguments: JSON.stringify({ file_path: path.join(root, 'tests', 'foo.test.ts') }),
      },
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.feedback).toContain('lecture seule');
    expect(fs.existsSync(marker)).toBe(false);

    const fresh = await runPreToolUseHook(root, {
      function: {
        name: 'create_file',
        arguments: JSON.stringify({ path: 'tests/nouveau.test.ts' }),
      },
    });
    expect(fresh.allowed).toBe(true);
  });
});
