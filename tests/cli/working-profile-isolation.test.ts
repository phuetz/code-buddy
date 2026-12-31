import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAgentFileModification } from '../../src/checkpoints/agent-write-ledger.js';
import { resolveUserConfigFile } from '../../src/config/toml-config.js';
import { SessionStore } from '../../src/persistence/session-store.js';
import { getCodeBuddyPath, getCodeBuddyProfilePath } from '../../src/utils/codebuddy-home.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

describe('working profile storage', () => {
  let root: string;
  let home: string;
  let profile: string;

  beforeEach(() => {
    root = makeTmpDir('working-profile-');
    home = path.join(root, 'home');
    profile = path.join(root, 'profile');
    fs.mkdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    vi.stubEnv('CODEBUDDY_SESSIONS_DIR', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTmpDir(root);
  });

  it('keeps session JSON and agent-write records under the explicit profile', async () => {
    const sentinel = path.join(home, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'sentinel');
    const witness = path.join(root, 'witness.txt');
    fs.writeFileSync(witness, 'agent edit');

    const store = new SessionStore({ useSQLite: false });
    const session = await store.createSession('profile session', 'fixture');
    const reopened = new SessionStore({ useSQLite: false });

    const edit = recordAgentFileModification(witness);
    expect(edit?.hash).toBeDefined();
    const ledgerFile = path.join(profile, 'checkpoints', 'agent-writes.json');
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    expect(ledger.entries[fs.realpathSync(witness)].hash).toBe(edit?.hash);
    expect(fs.existsSync(path.join(profile, 'sessions', `${session.id}.json`))).toBe(true);
    expect(await reopened.loadSession(session.id)).toMatchObject({ name: 'profile session' });
    expect(fs.readdirSync(home)).toEqual(['sentinel.txt']);
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('sentinel');
  });

  it('retains the HOME fallback for these stores and the alias for its existing callers', async () => {
    const legacy = path.join(root, 'legacy');
    vi.stubEnv('CODEBUDDY_HOME', undefined);
    vi.stubEnv('GROK_HOME', legacy);
    const sessions = path.join(home, '.codebuddy', 'sessions');
    const session = await new SessionStore({ useSQLite: false }).createSession('default session', 'fixture');

    expect(fs.existsSync(path.join(sessions, `${session.id}.json`))).toBe(true);
    expect(getCodeBuddyProfilePath('sessions')).toBe(sessions);
    expect(getCodeBuddyPath('sessions')).toBe(path.join(legacy, 'sessions'));
  });

  it('creates hook session and command log directories in the working profile', async () => {
    const { MoltbotHooksManager } = await import('../../src/hooks/moltbot/moltbot-hooks-manager.js');
    const hooks = new MoltbotHooksManager(root);
    try {
      expect(fs.readdirSync(profile).sort()).toEqual(['logs', 'sessions']);
      expect(fs.readdirSync(home)).toEqual([]);
    } finally {
      hooks.dispose();
    }
  });

  it('keeps the existing TOML layout and explicit file precedence', () => {
    const env = { CODEBUDDY_HOME: `  ${profile}  `, GROK_HOME: path.join(root, 'legacy') };
    expect(resolveUserConfigFile(env, home)).toBe(path.join(profile, '.codebuddy', 'config.toml'));
    const config = path.join(root, 'other.toml');
    expect(resolveUserConfigFile({ ...env, CODEBUDDY_CONFIG: config }, home)).toBe(config);
    expect(resolveUserConfigFile({ ...env, CODEBUDDY_HOME: '  ' }, home)).toBe(
      path.join(home, '.codebuddy', 'config.toml'),
    );
  });
});
