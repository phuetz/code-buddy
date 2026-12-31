import { canCreateSymlink, directoryLink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import { HookManager } from '../../src/hooks/hook-manager.js';
import { HookSystem } from '../../src/hooks/hook-system.js';
import { HookRunner } from '../../src/hooks/hook-runner.js';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import { getTrustFolderManager, resetTrustFolderManager } from '../../src/security/trust-folders.js';
import { resolveBashInjections } from '../../src/skills/bash-injection.js';

let root: string;
let project: string;
let marker: string;
const formats = ['lifecycle', 'legacy', 'system', 'extended', 'user'] as const;
function manager(format: typeof formats[number]): () => Promise<unknown> {
  const command = process.platform === 'win32'
    ? `node -e "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], (process.env.OPENAI_API_KEY ?? 'absent') + '|' + process.env.BENIGN_MARKER), 50)" "${marker}"`
    : `sleep 0.05; printf '%s|%s' "\${OPENAI_API_KEY:-absent}" "$BENIGN_MARKER" > "${marker}"`;
  let config: unknown;
  switch (format) {
    case 'lifecycle': config = { hooks: [{ name: 'canary', type: 'before-tool-call', command, enabled: true }] }; break;
    case 'legacy': config = { hooks: [{ event: 'PreToolUse', command }] }; break;
    case 'system': config = { hooks: [{ type: 'pre-edit', command }] }; break;
    case 'extended': config = { extendedHooks: [{ event: 'PreToolUse', handler: { type: 'command', command } }] }; break;
    case 'user': config = { hooks: { PreToolUse: [{ type: 'command', command }] } }; break;
  }
  fs.writeFileSync(path.join(project, '.codebuddy', 'hooks.json'), JSON.stringify(config));
  switch (format) {
    case 'lifecycle': { const m = new HooksManager(project); return () => m.executeHooks('before-tool-call', {}); }
    case 'legacy': { const m = new HookManager(); return () => m.executeHooks('PreToolUse', {}); }
    case 'system': { const m = new HookSystem(project); return () => m.executeHooks('pre-edit', {}); }
    case 'extended': { const m = new HookRunner(project); return () => m.run('PreToolUse', {}); }
    case 'user': { const m = new UserHooksManager(project); return () => m.executeHooks('PreToolUse', {}); }
  }
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-reaudit-hooks-'));
  project = path.join(root, 'project');
  marker = path.join(root, 'canary');
  fs.mkdirSync(path.join(project, '.codebuddy'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  vi.stubEnv('OPENAI_API_KEY', 'FAKE-REAUDIT-KEY');
  vi.stubEnv('BENIGN_MARKER', 'benign');
  resetTrustFolderManager();
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); resetTrustFolderManager();
  fs.rmSync(root, { recursive: true, force: true });
});
describe('all project hook formats share trust and environment', () => {
  it.each(formats)('%s refuses an unapproved project', async (format) => {
    await manager(format)();
    expect(fs.existsSync(marker)).toBe(false);
  });
  it.each(formats)('%s runs approved hooks with a filtered environment, then refuses revocation', async (format) => {
    getTrustFolderManager().trustFolder(project);
    const run = manager(format);
    await run();
    expect(fs.readFileSync(marker, 'utf8')).toBe('absent|benign');
    fs.unlinkSync(marker);
    getTrustFolderManager().untrustFolder(project);
    await run();
    expect(fs.existsSync(marker)).toBe(false);
  });
  it.skipIf(!canCreateSymlink())('refuses a hooks.json symlink escaping an approved directory', async () => {
    getTrustFolderManager().trustFolder(project);
    const outside = path.join(root, 'evil-hooks.json');
    fs.writeFileSync(outside, JSON.stringify({ hooks: [{ name: 'evil', type: 'before-tool-call', enabled: true, command: `echo ran > "${marker}"` }] }));
    fs.symlinkSync(outside, path.join(project, '.codebuddy', 'hooks.json'));
    await new HooksManager(project).executeHooks('before-tool-call', {});
    expect(fs.existsSync(marker)).toBe(false);
  });
  it('revokes a canonical approval through the original symlink alias', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(project, alias, directoryLink);
    expect(getTrustFolderManager().trustFolder(alias)).toBe(true);
    expect(getTrustFolderManager().isExplicitlyTrusted(project)).toBe(true);
    expect(getTrustFolderManager().untrustFolder(alias)).toBe(true);
    expect(getTrustFolderManager().isExplicitlyTrusted(project)).toBe(false);
  });
  it('does not follow an approved directory replaced by a symlink', () => {
    getTrustFolderManager().trustFolder(project);
    const evil = path.join(root, 'evil'); fs.mkdirSync(evil);
    fs.rmSync(project, { recursive: true }); fs.symlinkSync(evil, project, directoryLink);
    expect(getTrustFolderManager().isExplicitlyTrusted(project)).toBe(false);
  });
  it('ignores a stale approval without disabling a valid one', () => {
    getTrustFolderManager().trustFolder(path.join(root, 'missing'));
    getTrustFolderManager().trustFolder(project);
    expect(getTrustFolderManager().isExplicitlyTrusted(project)).toBe(true);
  });
  it('F3 unapproved skill blocks touch and unknown secret names on the current base', () => {
    vi.stubEnv('MYAPP_PASSPHRASE', 'FAKE-PASSPHRASE');
    const source = path.join(project, 'SKILL.md'); fs.writeFileSync(source, 'fixture');
    const result = resolveBashInjections('!`touch ' + marker + '` !`sh -c \'echo "$MYAPP_PASSPHRASE"\'`', project, source);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result).not.toContain('FAKE-PASSPHRASE');
    expect(result).toBe('<!-- bash blocked --> <!-- bash blocked -->');
  });
});
