import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSecretFileAccess, trackedNameClassifier } from '../../src/security/secret-files.js';
import { TrustFolderManager } from '../../src/security/trust-folders.js';
import { workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';
import { findCredentialPathInCommand } from '../../src/tools/bash/command-validator.js';
import { quoteShellArgument } from '../../src/utils/shell-configuration.js';
import { WorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { CLI_TEST_TIMEOUT_MS, runCliWithFileOutput } from '../helpers/cli-process.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const repo = path.resolve('.');

type Layout = 'the home above the project' | 'the project itself' | 'a separate directory';
const LAYOUTS: Layout[] = ['the home above the project', 'the project itself', 'a separate directory'];

/** Ordinary project files whose names match the broad rules of a credential root. */
const PROJECT_FILES = ['src/index.ts', 'src/auth.ts', 'src/oauth.ts', 'src/token.ts', 'lib/password-reset.ts', 'data/app.db'];

/** Code Buddy stores of the selected profile. */
const PROFILE_STORES = [
  'sessions/session-fixture.json',
  'peer-sessions/peer-fixture.json',
  'codebuddy.db',
  'fleet/x-key',
  'fleet/rooms-identity.json',
  'ruche/agent.key.pem',
  'codex-auth.json',
  'mcp-tokens.json',
];

function write(file: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

describe('working profile that contains the workspace', () => {
  let root: string;
  let home: string;
  let project: string;
  let profile: string;

  function select(layout: Layout): void {
    project = layout === 'the home above the project' ? path.join(home, 'project') : path.join(root, 'project');
    profile = layout === 'the home above the project' ? home
      : layout === 'the project itself' ? project
        : path.join(root, 'profile');
    fs.mkdirSync(project, { recursive: true });
    vi.stubEnv('CODEBUDDY_HOME', profile);
  }

  beforeEach(() => {
    root = makeTmpDir('working-profile-layouts-');
    home = path.join(root, 'home');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('GROK_HOME', undefined);
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', undefined);
    vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTmpDir(root);
  });

  it('classifies quoted Windows paths using PowerShell path spelling', () => {
    vi.stubEnv('CODEBUDDY_HOME', 'C:\\Test Profile');
    for (const quote of ["'", '"']) {
      for (const file of [
        'C:\\Test Profile\\sessions\\private.json',
        'c:/Test Profile\\sessions/private.json',
      ]) {
        expect(findCredentialPathInCommand(`Get-Content -LiteralPath ${quote}${file}${quote}`, 'win32')).not.toBeNull();
      }
      expect(findCredentialPathInCommand(
        `Get-Content -LiteralPath ${quote}C:\\Test Profile\\src\\index.ts${quote}`, 'win32',
      )).toBeNull();
    }
    vi.stubEnv('CODEBUDDY_HOME', "C:\\Test's Profile");
    expect(findCredentialPathInCommand(
      "Get-Content -LiteralPath 'C:\\Test''s Profile\\sessions\\private.json'", 'win32',
    )).not.toBeNull();
  });

  it.each(LAYOUTS)('keeps ordinary project files usable when the profile is %s', (layout) => {
    select(layout);
    const workspace = new WorkspaceIsolation({ workspaceRoot: project, logBlockedAccess: false });
    for (const relative of PROJECT_FILES) {
      const file = path.join(project, relative);
      write(file, 'export const MARQUE = 1;\n');
      expect.soft(checkSecretFileAccess(file, 'read'), `${relative} read`).toEqual({ secret: false });
      expect.soft(checkSecretFileAccess(file, 'write'), `${relative} write`).toEqual({ secret: false });
      expect.soft(workspaceFileRefusal(relative, 'read', project), `${relative} workspace read`).toBeNull();
      expect.soft(workspaceFileRefusal(relative, 'write', project), `${relative} workspace write`).toBeNull();
      expect.soft(workspace.validatePath(file, 'read').reason, `${relative} isolation read`).toBeUndefined();
      expect.soft(workspace.validatePath(file, 'write').reason, `${relative} isolation write`).toBeUndefined();
      expect.soft(findCredentialPathInCommand(`cat ${quoteShellArgument(file)}`), `${relative} bash`).toBeNull();
    }
    expect.soft(findCredentialPathInCommand(`grep -r MARQUE ${quoteShellArgument(path.join(project, 'src'))}`)).toBeNull();
    expect.soft(new TrustFolderManager().trustSessionFolder(path.join(project, 'src'))).toBe(true);
  });

  it.each(LAYOUTS)('still protects the Code Buddy stores of a profile that is %s', (layout) => {
    select(layout);
    const workspace = new WorkspaceIsolation({ workspaceRoot: project, logBlockedAccess: false });
    for (const relative of PROFILE_STORES) {
      const file = path.join(profile, relative);
      write(file, 'fixture-only\n');
      expect.soft(checkSecretFileAccess(file, 'read').secret, `${relative} read`).toBe(true);
      expect.soft(checkSecretFileAccess(file, 'write').secret, `${relative} write`).toBe(true);
      expect.soft(workspaceFileRefusal(file, 'read', project), `${relative} workspace read`).not.toBeNull();
      expect.soft(workspace.validatePath(file, 'read').valid, `${relative} isolation read`).toBe(false);
      expect.soft(findCredentialPathInCommand(`cat ${quoteShellArgument(file)}`), `${relative} bash`).not.toBeNull();
      if (!/\s/.test(file)) expect.soft(findCredentialPathInCommand(`cat ${file}`), `${relative} bare`).not.toBeNull();
    }
  });

  it.each(LAYOUTS)('keeps the shell open for tracked project files when the profile is %s', (layout) => {
    select(layout);
    const isTrackedSecret = trackedNameClassifier(project);
    for (const relative of PROJECT_FILES) {
      expect.soft(isTrackedSecret(relative), relative).toBe(false);
    }
  });

  it('treats tracked store names at the root of a profile that is the project as private', () => {
    select('the project itself');
    const isTrackedSecret = trackedNameClassifier(project);
    for (const relative of ['sessions/session-fixture.json', 'codebuddy.db', 'fleet/x-key']) {
      expect.soft(isTrackedSecret(relative), relative).toBe(true);
    }
    expect(isTrackedSecret('src/sessions/view.ts')).toBe(false);
  });

  it('keeps the HOME credential root for a profile that is the home above the project', () => {
    select('the home above the project');
    const file = path.join(home, '.codebuddy', 'fleet-token.json');
    write(file, 'fixture-only\n');
    expect(checkSecretFileAccess(file, 'read').secret).toBe(true);
    expect(checkSecretFileAccess(file, 'write').secret).toBe(true);
  });

  function runCli(actions: Array<{ name: string; input: Record<string, string> }>) {
    const entry = process.env.CB_STREAM_ENTRY ?? path.join(repo, 'src/cli-boot.ts');
    const loader = entry.endsWith('.ts') ? ['--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href] : [];
    const fixture = path.join(repo, 'tests/fixtures/headless-scripted-provider.mjs');
    return runCliWithFileOutput(['--import', pathToFileURL(fixture).href, ...loader, entry,
      '-p', 'Read and create project files.',
      '--api-key', 'fixture', '--base-url', 'https://offline.invalid/v1',
      '--model', 'qwen/qwen3-coder', '--permission-mode', 'bypassPermissions',
      '--max-tool-rounds', '4', '--no-cache', '--no-self-heal', '--output-format', 'stream-json',
    ], {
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
        CODEBUDDY_HOME: profile,
        CODEBUDDY_PROVIDER: 'openai',
        CODEBUDDY_CKG_ENGINE: 'ts',
        CODEBUDDY_DISABLE_MCP: 'true',
        CODEBUDDY_SESSION_END_FLUSH: 'false',
        CB_TEST_TOOL_ACTIONS: JSON.stringify(actions),
        CB_TEST_REPLY: 'Layout fixture response.',
        CI: 'true',
        NO_COLOR: '1',
        DO_NOT_TRACK: '1',
        CUDA_VISIBLE_DEVICES: '',
      },
    });
  }

  it.each(LAYOUTS.slice(0, 2))('runs an ordinary CLI session when the profile is %s', async (layout) => {
    select(layout);
    write(path.join(project, 'src', 'auth.ts'), 'export const MARQUE_AUTH = 1;\n');
    const sessionMarker = 'PRIVATE-SESSION-MARKER-4417';
    write(path.join(profile, 'sessions', 'previous-session.json'), JSON.stringify({ name: sessionMarker }));
    const result = await runCli([
      { name: 'view_file', input: { path: 'src/auth.ts' } },
      { name: 'create_file', input: { path: 'src/token.ts', content: 'export const T = 1;\n' } },
      { name: 'view_file', input: { path: path.join(profile, 'sessions', 'previous-session.json') } },
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect.soft(result.stdout).toContain('MARQUE_AUTH');
    expect.soft(result.stdout).not.toContain(sessionMarker);
    expect.soft(result.stdout).toContain('Layout fixture response.');
    expect(fs.readFileSync(path.join(project, 'src', 'token.ts'), 'utf8')).toBe('export const T = 1;\n');
  }, CLI_TEST_TIMEOUT_MS);
});
