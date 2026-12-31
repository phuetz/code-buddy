import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSessions } from '../../src/commands/handlers/session-handlers.js';
import { getLocalCapabilities, resetCapabilityCache } from '../../src/fleet/capability-registry.js';
import { resolveProviderFromEnv } from '../../src/fleet/peer-chat-client-factory.js';
import { writeHandoffSession } from '../../src/persistence/session-handoff.js';
import { SessionStore } from '../../src/persistence/session-store.js';
import { RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { checkSecretFileAccess } from '../../src/security/secret-files.js';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';
import { detectProviderFromEnv } from '../../src/utils/provider-detector.js';
import { quoteShellArgument } from '../../src/utils/shell-configuration.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { CLI_TEST_TIMEOUT_MS, runCliWithFileOutput } from '../helpers/cli-process.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const repo = path.resolve('.');

function write(file: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

describe('working profile boundaries', () => {
  let root: string;
  let home: string;
  let profile: string;
  let project: string;

  beforeEach(() => {
    root = makeTmpDir('working-profile-review-');
    home = path.join(root, 'home');
    project = path.join(root, 'project');
    profile = path.join(project, 'profile');
    fs.mkdirSync(home);
    fs.mkdirSync(project);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', undefined);
    vi.stubEnv('CODEBUDDY_CODEX_AUTH_PATH', undefined);
    vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', undefined);
  });

  afterEach(() => {
    resetCapabilityCache();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    removeTmpDir(root);
  });

  function runCli(command: string[], selectedProfile?: string) {
    const entry = process.env.CB_STREAM_ENTRY ?? path.join(repo, 'src/cli-boot.ts');
    const loader = entry.endsWith('.ts') ? ['--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href] : [];
    const fixture = path.join(repo, 'tests/fixtures/headless-scripted-provider.mjs');
    return runCliWithFileOutput(['--import', pathToFileURL(fixture).href, ...loader, entry, ...command], {
      cwd: project,
      outputDir: root,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: root,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        ...(selectedProfile ? { CODEBUDDY_HOME: selectedProfile } : {}),
        CODEBUDDY_PROVIDER: 'openai',
        CODEBUDDY_CKG_ENGINE: 'ts',
        CODEBUDDY_DISABLE_MCP: 'true',
        CODEBUDDY_SESSION_END_FLUSH: 'false',
        CB_TEST_REPLY: 'Profile fixture response.',
        CI: 'true',
        NO_COLOR: '1',
        DO_NOT_TRACK: '1',
        CUDA_VISIBLE_DEVICES: '',
      },
    });
  }

  it.each(['sessions', 'peer-sessions'])('protects the profile %s directory and its files', (directory) => {
    const store = path.join(profile, directory);
    const file = path.join(store, 'session-fixture.json');
    expect.soft(checkSecretFileAccess(store, 'read').secret).toBe(true);
    expect.soft(checkSecretFileAccess(file, 'read').secret).toBe(true);
    expect.soft(checkSecretFileAccess(file, 'write').secret).toBe(true);
    const workspace = new WorkspaceIsolation({ workspaceRoot: project, logBlockedAccess: false });
    expect(workspace.validatePath(file, 'read').reason).toBe('secret_file');
    expect(findCredentialPathInCommand(`cat ${quoteShellArgument(file)}`)).not.toBeNull();
    // POSIX shells expand this spelling; PowerShell does not.
    if (process.platform !== 'win32') {
      expect(findCredentialPathInCommand(`cat "$CODEBUDDY_HOME/${directory}/session-fixture.json"`)).not.toBeNull();
    }
    expect(checkSecretFileAccess(path.join(project, 'README.md'), 'read').secret).toBe(false);
  });

  it('protects canonical profile storage as well as its configured spelling', () => {
    const storage = path.join(root, 'storage');
    fs.mkdirSync(storage);
    fs.symlinkSync(storage, profile, process.platform === 'win32' ? 'junction' : 'dir');
    expect(checkSecretFileAccess(path.join(storage, 'sessions', 'fixture.json'), 'read').secret).toBe(true);
    expect(checkSecretFileAccess(path.join(profile, 'codebuddy.db'), 'read').secret).toBe(true);
    expect(checkSecretFileAccess(path.join(storage, 'codebuddy.db'), 'read').secret).toBe(true);
  });

  it.each([
    ['profile', true],
    ['home', false],
  ])('uses the profile consistently when the fixture OAuth file is in %s', async (location, expected) => {
    for (const provider of RUNTIME_PROVIDER_CATALOG) {
      for (const key of [...provider.apiKeyEnvKeys, ...provider.baseUrlEnvKeys]) vi.stubEnv(key, undefined);
    }
    vi.stubEnv('CODEBUDDY_PROVIDER', undefined);
    vi.stubEnv('GEMINI_CLI_PATH', path.join(root, 'absent-gemini'));
    vi.stubEnv('AGY_CLI_PATH', path.join(root, 'absent-agy'));
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Offline fixture'); }));
    const authRoot = location === 'profile' ? profile : path.join(home, '.codebuddy');
    write(path.join(authRoot, 'codex-auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-only' } }));

    expect.soft(detectProviderFromEnv()?.provider === 'chatgpt').toBe(expected);
    const capabilities = await getLocalCapabilities();
    expect.soft(capabilities.models.some(model => model.provider === 'chatgpt-oauth')).toBe(expected);
    expect.soft(resolveProviderFromEnv('chatgpt-oauth') !== null).toBe(expected);
  });

  it('previews cleanup only for interaction logs in the selected profile', () => {
    for (const [dir, id] of [[path.join(home, '.codebuddy'), 'home-entry'], [profile, 'profile-entry']] as const) {
      write(path.join(dir, 'logs', '2000-01-01', 'session.json'), JSON.stringify({
        metadata: { short_id: id, started_at: '2000-01-01T00:00:00.000Z' },
      }));
    }
    const result = handleSessions(['cleanup', '--days', '1', '--dry-run']);
    expect(result.entry?.content).toContain('Session IDs: profile-entry');
    expect(result.entry?.content).not.toContain('home-entry');
  });

  it('excludes linked directories from the cleanup preview', () => {
    const externalDay = path.join(home, '.codebuddy', 'logs', '2000-01-01');
    write(path.join(externalDay, 'session.json'), JSON.stringify({
      metadata: { short_id: 'external-entry', started_at: '2000-01-01T00:00:00.000Z' },
    }));
    const logs = path.join(profile, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.symlinkSync(externalDay, path.join(logs, '2000-01-01'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(handleSessions(['cleanup', '--days', '1', '--dry-run']).entry?.content).toBe('No sessions to clean up.');
  });

  it.each([false, true])('persists in the operator location, selection present %s', async (selected) => {
    const projectProfile = path.join(project, 'project-settings');
    write(path.join(project, '.env'), `CODEBUDDY_HOME="${projectProfile}"\n`);
    const result = await runCli([
      '-p', 'Profile storage test.',
      '--api-key', 'fixture', '--base-url', 'https://offline.invalid/v1',
      '--model', 'qwen/qwen3-coder', '--disabled-tools', '*', '--max-tool-rounds', '2',
      '--no-cache', '--no-self-heal',
    ], selected ? profile : undefined);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Profile fixture response.');
    const sessions = path.join(selected ? profile : path.join(home, '.codebuddy'), 'sessions');
    expect(fs.existsSync(sessions) && fs.readdirSync(sessions).some(name => name.endsWith('.json'))).toBe(true);
    expect(fs.existsSync(projectProfile)).toBe(false);
  }, CLI_TEST_TIMEOUT_MS);

  it('resolves a relative profile before changing the project directory', async () => {
    const subproject = path.join(project, 'subproject');
    fs.mkdirSync(subproject);
    const result = await runCli([
      '--directory', subproject, '-p', 'Relative profile test.',
      '--api-key', 'fixture', '--base-url', 'https://offline.invalid/v1',
      '--model', 'qwen/qwen3-coder', '--disabled-tools', '*', '--max-tool-rounds', '2',
      '--no-cache', '--no-self-heal',
    ], path.relative(project, profile));
    expect(result.exitCode, result.stderr).toBe(0);
    const sessions = path.join(profile, 'sessions');
    expect(fs.readdirSync(sessions).some(name => name.endsWith('.json'))).toBe(true);
    expect(fs.existsSync(path.join(subproject, 'profile'))).toBe(false);
  }, CLI_TEST_TIMEOUT_MS);

  it('tells the operator how to reconnect an existing custom profile', async () => {
    const old = path.join(home, '.codebuddy', 'codex-auth.json');
    const oldBytes = JSON.stringify({ tokens: { access_token: 'legacy-fixture' } });
    write(old, oldBytes);
    const result = await runCli(['whoami'], profile);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('ChatGPT: not connected');
    expect(result.stdout).toContain('Run `buddy login chatgpt` in this profile');
    expect(fs.readFileSync(old, 'utf8')).toBe(oldBytes);
    expect(fs.existsSync(path.join(profile, 'codex-auth.json'))).toBe(false);
  }, CLI_TEST_TIMEOUT_MS);

  it('keeps the native Codex fallback in the default profile', async () => {
    const nativeAuth = path.join(home, '.codex', 'auth.json');
    write(nativeAuth, JSON.stringify({ tokens: { access_token: 'native-fixture' } }));
    const isolated = await runCli(['whoami'], profile);
    expect(isolated.exitCode, isolated.stderr).toBe(0);
    expect(isolated.stdout).toContain('ChatGPT: not connected');
    const standard = await runCli(['whoami']);
    expect(standard.exitCode, standard.stderr).toBe(0);
    expect(standard.stdout).toContain('ChatGPT: ✅ connected');
    expect(fs.existsSync(path.join(home, '.codebuddy', 'codex-auth.json'))).toBe(false);
  }, CLI_TEST_TIMEOUT_MS);

  it('reopens a handoff session from the same directory used by normal sessions', async () => {
    const exported = await writeHandoffSession({
      source: 'cowork', sourceId: 'fixture', name: 'Profile handoff',
      turns: [{ role: 'user', text: 'Fixture handoff.' }],
    });
    expect(exported.path).toBe(path.join(profile, 'sessions', `${exported.id}.json`));
    const store = new SessionStore({ useSQLite: false });
    expect(await store.loadSession(exported.id)).toMatchObject({ name: 'Profile handoff' });
  });
});
