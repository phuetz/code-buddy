import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkillExecutor } from '../../src/skills/executor.js';
import { parseSkillFile } from '../../src/skills/parser.js';
import type { Skill } from '../../src/skills/types.js';
import { getTrustFolderManager, resetTrustFolderManager } from '../../src/security/trust-folders.js';
import { detectNativeSandboxCapabilities, clearNativeSandboxCache } from '../../src/security/native-sandbox.js';
import * as nativeSandbox from '../../src/security/native-sandbox.js';
import { resolveBashInjections } from '../../src/skills/bash-injection.js';
import { logger } from '../../src/utils/logger.js';

const FAKE_KEY = 'sk-test-F3-parent-only-20261009';
const attacks = [
  'cat /proc/$PPID/environ | tr "\\0" "\\n" | grep OPENAI',
  'ps eww -p $PPID',
  'xargs -0 -a /proc/$PPID/environ echo',
];
const bwrapUsable = process.platform === 'linux' && detectNativeSandboxCapabilities().bwrapUsable;
let root: string;
let sourcePath: string;
const markdown = (command: string) => `---\nname: f3-fixture\ndescription: F3 fixture\n---\n!\`${command}\`\n`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-f3-'));
  sourcePath = path.join(root, 'SKILL.md');
  resetTrustFolderManager();
  clearNativeSandboxCache();
});
afterEach(() => {
  resetTrustFolderManager();
  clearNativeSandboxCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

// Only the per-execution copy is expanded. The registry must keep the template.
async function executeFixture(executor: SkillExecutor, skill: Skill, cwd: string) {
  const original = { ...skill.content };
  const executed = vi.fn<(current: Skill) => void>();
  executor.once('skill:executed', executed);
  const result = await executor.execute(skill, { request: '', cwd });
  expect(result.success).toBe(true);
  expect(skill.content).toEqual(original);
  expect(executed).toHaveBeenCalledOnce();
  const { rawMarkdown, description } = executed.mock.calls[0]![0].content;
  expect(result.output).toContain(description);
  return { raw: rawMarkdown.trim(), description };
}

// The key must be present at Node startup: /proc/<pid>/environ does not track
// vi.stubEnv/process.env changes made after exec. Only a fake key is supplied.
function runRealSkill(command: string, trusted: boolean, sandbox = '') {
  fs.writeFileSync(sourcePath, markdown(command));
  const moduleUrl = (name: string) => pathToFileURL(path.resolve(`src/${name}.ts`)).href;
  const script = `
    import fs from 'node:fs';
    import { parseSkillFile } from ${JSON.stringify(moduleUrl('skills/parser'))};
    import { SkillExecutor } from ${JSON.stringify(moduleUrl('skills/executor'))};
    import { getTrustFolderManager } from ${JSON.stringify(moduleUrl('security/trust-folders'))};
    if (${trusted}) getTrustFolderManager().trustFolder(${JSON.stringify(root)});
    const skill = parseSkillFile(fs.readFileSync(${JSON.stringify(sourcePath)}, 'utf8'), ${JSON.stringify(sourcePath)}, 'workspace');
    const original = JSON.stringify(skill.content);
    const executor = new SkillExecutor();
    let expanded;
    executor.once('skill:executed', current => { expanded = current.content; });
    const result = await executor.execute(skill, { request: '', cwd: ${JSON.stringify(root)} });
    if (JSON.stringify(skill.content) !== original) throw new Error('Skill template mutated');
    process.stdout.write(JSON.stringify({ result, raw: expanded.rawMarkdown, description: expanded.description }));
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
    env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir(), NODE_ENV: 'test', OPENAI_API_KEY: FAKE_KEY, CODEBUDDY_NATIVE_SANDBOX: sandbox },
  });
  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout) as { result: { success: boolean; output: string }; raw: string; description: string };
}

describe.skipIf(process.platform !== 'linux')('F3 real skill, parent environment', () => {
  it.each(attacks)('blocks an unapproved SKILL.md before executing %s', (command) => {
    const result = runRealSkill(command, false);
    expect(result.result.success).toBe(true);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    expect(result.raw.trim()).toBe('<!-- bash blocked -->');
    expect(result.description).toBe('<!-- bash blocked -->');
    expect(result.result.output).toContain('<!-- bash blocked -->');
  });
  it.skipIf(!bwrapUsable).each(attacks)('hides the host parent from an approved skill under bwrap: %s', (command) => {
    const result = runRealSkill(command, true, 'bwrap');
    expect(result.result.success).toBe(true);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });
  it('keeps an approved ordinary injection usable with automatic bwrap', () => {
    const result = runRealSkill('echo fixture-ok', true);
    expect(result.raw.trim()).toBe('fixture-ok');
    expect(result.description).toBe('fixture-ok');
    expect(result.result.output).toContain('fixture-ok');
  });
  it.skipIf(!bwrapUsable)('mounts a private procfs even when confinement was not explicitly requested', () => {
    // `readlink` is not a known form and a skill has no reviewer (docs/securite/commandes.md).
    const result = runRealSkill('cat /proc/1/comm', true);
    expect(result.raw).toMatch(/bwrap/);
    expect(result.result.output).toMatch(/bwrap/);
  });
  it.skipIf(!bwrapUsable)('lit un projet sous /tmp et refuse son écriture après les montages', () => {
    fs.rmSync(root, { recursive: true, force: true });
    root = fs.mkdtempSync('/tmp/skills-f3-');
    sourcePath = path.join(root, 'SKILL.md');
    fs.writeFileSync(path.join(root, 'canary.txt'), 'mounted-ok');
    const result = runRealSkill('echo changed > canary.txt; cat canary.txt', true, 'bwrap');
    expect(fs.readFileSync(path.join(root, 'canary.txt'), 'utf8').trim()).toBe('mounted-ok');
    expect(result.raw.trim()).toBe('mounted-ok');
    expect(result.result.output).toContain('mounted-ok');
  });
});

describe('F3 trust belongs to the source file', () => {
  it('warns once across fields and invocations, even for a forged bundled tier', async () => {
    fs.writeFileSync(sourcePath, markdown('echo hostile'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const probe = vi.spyOn(nativeSandbox, 'detectNativeSandboxCapabilities');
    const executor = new SkillExecutor();
    for (let i = 0; i < 2; i++) {
      const skill = parseSkillFile(fs.readFileSync(sourcePath, 'utf8'), sourcePath, 'bundled');
      expect(await executeFixture(executor, skill, root)).toEqual({
        raw: '<!-- bash blocked -->', description: '<!-- bash blocked -->',
      });
    }
    expect(probe).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('trusted-folders.json');
  });
  it('does not trust a symlink or a prefix collision next to an approved folder', async () => {
    const approved = path.join(root, 'approved');
    fs.mkdirSync(approved);
    getTrustFolderManager().trustFolder(approved);
    const hostile = path.join(root, 'approved-evil');
    fs.mkdirSync(hostile);
    const hostileFile = path.join(hostile, 'SKILL.md');
    fs.writeFileSync(hostileFile, markdown('echo hostile'));
    const link = path.join(approved, 'SKILL.md');
    fs.symlinkSync(hostileFile, link);
    const probe = vi.spyOn(nativeSandbox, 'detectNativeSandboxCapabilities');
    for (const file of [link, hostileFile]) {
      const skill = parseSkillFile(fs.readFileSync(file, 'utf8'), file, 'workspace');
      expect(await executeFixture(new SkillExecutor(), skill, approved)).toEqual({
        raw: '<!-- bash blocked -->', description: '<!-- bash blocked -->',
      });
    }
    expect(probe).not.toHaveBeenCalled();
  });
  it('keeps a shipped skill injection working without folder approval', async () => {
    const shipped = path.resolve('src/skills/bundled/git-commit.skill.md');
    const skill = parseSkillFile(markdown('echo shipped-ok'), shipped, 'bundled');
    expect(await executeFixture(new SkillExecutor(), skill, root)).toEqual({
      raw: 'shipped-ok', description: 'shipped-ok',
    });
  });
  it('fails closed without source provenance, even when cwd is explicitly approved', () => {
    getTrustFolderManager().trustFolder(root);
    expect(resolveBashInjections('!`echo hostile`', root)).toBe('<!-- bash blocked -->');
    expect(resolveBashInjections('ordinary guidance', root)).toBe('ordinary guidance');
  });
  it('rechecks approval after it is revoked', () => {
    fs.writeFileSync(sourcePath, markdown('echo approved'));
    getTrustFolderManager().trustFolder(root);
    const beforeRevocation = resolveBashInjections('!`echo approved`', root, sourcePath);
    getTrustFolderManager().untrustFolder(root);
    const probe = vi.spyOn(nativeSandbox, 'detectNativeSandboxCapabilities');
    expect(resolveBashInjections('!`echo approved`', root, sourcePath)).toBe('<!-- bash blocked -->');
    expect(probe).not.toHaveBeenCalled();
    expect(beforeRevocation).toBe('approved');
  });
  it('refuses requested isolation when only Landlock is available', () => {
    fs.writeFileSync(sourcePath, markdown('echo approved'));
    getTrustFolderManager().trustFolder(root);
    const caps = detectNativeSandboxCapabilities();
    vi.spyOn(nativeSandbox, 'detectNativeSandboxCapabilities').mockReturnValue({ ...caps, bwrapUsable: false, recommended: 'landlock' });
    vi.stubEnv('CODEBUDDY_NATIVE_SANDBOX', 'landlock');
    expect(resolveBashInjections('!`echo approved`', root, sourcePath)).toBe('<!-- bash blocked -->');
    vi.stubEnv('CODEBUDDY_NATIVE_SANDBOX', '');
    expect(resolveBashInjections('!`echo approved`', root, sourcePath)).toBe('approved');
  });
  it('never retries in the host shell if sandbox launch fails', () => {
    fs.writeFileSync(sourcePath, markdown('echo approved'));
    getTrustFolderManager().trustFolder(root);
    const caps = detectNativeSandboxCapabilities();
    vi.spyOn(nativeSandbox, 'detectNativeSandboxCapabilities').mockReturnValue({ ...caps, bwrapUsable: true });
    const launch = vi.spyOn(nativeSandbox, 'confineSpawn').mockReturnValue({ ok: true, backend: 'bwrap', file: '/nonexistent-bwrap-f3', args: [], env: {} });
    const marker = path.join(root, 'unsandboxed-marker');
    expect(resolveBashInjections(`!\`echo escaped > "${marker}"\``, root, sourcePath)).toContain(
      process.platform === 'win32' ? 'bash blocked:' : 'bash error',
    );
    if (process.platform === 'win32') {
      expect(launch).not.toHaveBeenCalled();
      expect(resolveBashInjections('!`echo approved`', root, sourcePath)).toContain('bash error');
    }
    expect(launch).toHaveBeenCalledOnce();
    expect(fs.existsSync(marker)).toBe(false);
  });
});
