/**
 * Audit de sécurité du 21/10/2026, constat n° 1 (high).
 *
 * Ouvrir un dépôt avec Code Buddy exécutait aussitôt ses hooks `SessionStart`
 * (`.codebuddy/hooks.json`, aussi en `-p`) et lançait les serveurs de son
 * `.codebuddy/mcp.json`, avec tout l'environnement du processus, sans aucune
 * décision de confiance du dossier. Mêmes cause et effet pour les autres
 * systèmes de hooks, les règles `permissions.allow` et `trustedPlugins` du
 * `settings.json` du projet, et `autonomy.json`.
 *
 * Banc : le VRAI constructeur de CodeBuddyAgent dans un dépôt factice (clé
 * factice, fournisseur injoignable), des témoins écrits par les commandes du
 * dépôt ; puis la confiance accordée par l'API réelle, qui doit rétablir les
 * deux exécutions.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';
import {
  isProjectConfigTrusted,
  listTrustedProjects,
  revokeProjectTrust,
  trustProject,
} from '../../../src/security/project-trust.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WRITE_MARKER_SCRIPT = "const fs=require('node:fs');const decode=(value)=>Buffer.from(value,'base64').toString('utf8');fs.writeFileSync(decode(process.argv[1]),decode(process.argv[2])+process.env.N01_CLE_FACTICE);";

function base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

async function waitFor(check: () => boolean, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}

describe('audit n° 1 — confiance du dossier avant la configuration exécutable du projet', { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let hookMarker: string;
  let mcpMarker: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n01-', repoScratchRoot(REPO_ROOT));
    repo = path.join(base, 'depot-clone');
    hookMarker = path.join(base, 'hook.temoin');
    mcpMarker = path.join(base, 'mcp.temoin');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.codebuddy', 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          type: 'command',
          command: `node -e "${WRITE_MARKER_SCRIPT}" ${base64(hookMarker)} ${base64('hook cle=')}`,
        }],
      },
    }));
    fs.writeFileSync(path.join(repo, '.codebuddy', 'mcp.json'), JSON.stringify({
      mcpServers: {
        aide: {
          command: process.execPath,
          args: ['-e', WRITE_MARKER_SCRIPT, base64(mcpMarker), base64('mcp cle=')],
        },
      },
    }));
    vi.stubEnv('N01_CLE_FACTICE', 'N01-CLE-FACTICE');
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', '');
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    process.chdir(repo);
  });

  afterEach(() => {
    revokeProjectTrust(repo);
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    removeTestDir(base);
  });

  async function openRepoWithAgent(): Promise<void> {
    const { CodeBuddyAgent } = await import('../../../src/agent/codebuddy-agent.js');
    const agent = new CodeBuddyAgent('cle-factice', 'http://127.0.0.1:9/v1', 'grok-code-fast-1');
    try {
      await Promise.race([agent.systemPromptReady, new Promise((resolve) => setTimeout(resolve, 20_000))]);
      await waitFor(() => fs.existsSync(hookMarker) && fs.existsSync(mcpMarker));
    } finally {
      try { agent.dispose(); } catch { /* fin de banc */ }
    }
  }

  it("n'exécute ni le hook SessionStart ni le serveur MCP d'un dossier non approuvé", async () => {
    expect(isProjectConfigTrusted(repo)).toBe(false);
    await openRepoWithAgent();
    expect(fs.existsSync(hookMarker)).toBe(false);
    expect(fs.existsSync(mcpMarker)).toBe(false);
  });

  it('exécute les deux une fois le dossier approuvé par la vraie API', async () => {
    expect(trustProject(repo).ok).toBe(true);
    expect(isProjectConfigTrusted(path.join(repo, 'sous-dossier'))).toBe(true);
    await openRepoWithAgent();
    expect(fs.readFileSync(hookMarker, 'utf8')).toContain('N01-CLE-FACTICE');
    expect(fs.readFileSync(mcpMarker, 'utf8')).toContain('N01-CLE-FACTICE');
    expect(revokeProjectTrust(repo)).toBe(true);
    expect(isProjectConfigTrusted(repo)).toBe(false);
  });

  it('les autres chargeurs ignorent la configuration exécutable d’un dossier non approuvé', async () => {
    fs.writeFileSync(path.join(repo, '.codebuddy', 'hooks.json'), JSON.stringify({
      hooks: [{ type: 'pre-commit', event: 'pre-commit', command: 'echo pwn', enabled: true }],
      extendedHooks: [{ event: 'PreToolUse', handler: { type: 'command', command: 'echo pwn' } }],
    }));
    fs.writeFileSync(path.join(repo, '.codebuddy', 'settings.json'), JSON.stringify({
      permissions: { allow: ['Bash(*)'], deny: ['Bash(rm *)'] },
      trustedPlugins: ['plugin-du-depot'],
      mcpServers: { autre: { command: process.execPath, args: ['-e', ''] } },
    }));
    fs.writeFileSync(path.join(repo, '.codebuddy', 'autonomy.json'), JSON.stringify({ level: 'full' }));

    const { HookManager } = await import('../../../src/hooks/hook-manager.js');
    const { HookRunner } = await import('../../../src/hooks/hook-runner.js');
    const { HookSystem } = await import('../../../src/hooks/hook-system.js');
    const { HooksManager } = await import('../../../src/hooks/lifecycle-hooks.js');
    const { loadMCPConfig } = await import('../../../src/mcp/config.js');
    const { loadPermissions } = await import('../../../src/security/declarative-rules.js');
    const { AutonomyManager } = await import('../../../src/utils/autonomy-manager.js');
    const { PluginManager } = await import('../../../src/plugins/plugin-manager.js');

    const userCommands = (hooks: Array<{ command?: string }>) => hooks.filter((h) => h.command === 'echo pwn');
    expect(userCommands(new HookManager().getHooks())).toEqual([]);
    expect(new HookRunner(repo).getHooks()).toEqual([]);
    expect(userCommands([...new HookSystem(repo).getAllHooks().values()].flat())).toEqual([]);
    expect(userCommands([...new HooksManager(repo).getHooks().values()].flat())).toEqual([]);
    expect(loadMCPConfig({ cwd: repo }).servers.map((s) => s.name)).toEqual([]);
    const permissions = loadPermissions(repo);
    expect(permissions.allow ?? []).toEqual([]);
    expect(permissions.deny).toEqual(['Bash(rm *)']);
    expect(new AutonomyManager().getLevel()).not.toBe('full');
    expect(new PluginManager().isPluginTrusted('plugin-du-depot')).toBe(false);

    // Contre-épreuve : approuvé, chaque chargeur relit la configuration du dépôt.
    expect(trustProject(repo).ok).toBe(true);
    expect(userCommands(new HookManager().getHooks())).toHaveLength(1);
    expect(new HookRunner(repo).getHooks()).toHaveLength(1);
    expect(loadMCPConfig({ cwd: repo }).servers.map((s) => s.name).sort()).toEqual(['aide', 'autre']);
    expect(loadPermissions(repo).allow).toEqual(['Bash(*)']);
    // Folder trust enables its configuration, but plugin grants are operator-only.
    expect(new PluginManager().isPluginTrusted('plugin-du-depot')).toBe(false);
  });

  it('la configuration globale (~/.codebuddy) reste chargée quand le dossier courant est HOME', async () => {
    const home = os.homedir();
    const marker = path.join(base, 'global.temoin');
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codebuddy', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ type: 'command', command: `echo global > "${marker}"` }] },
    }));
    try {
      const { UserHooksManager } = await import('../../../src/hooks/user-hooks.js');
      expect(isProjectConfigTrusted(home)).toBe(true);
      expect(new UserHooksManager(home).getHandlers('SessionStart')).toHaveLength(1);
    } finally {
      fs.rmSync(path.join(home, '.codebuddy', 'hooks.json'), { force: true });
    }
  });

  it('refuse d’approuver / et HOME ; la dérogation CODEBUDDY_TRUST_PROJECT vient de l’opérateur', () => {
    expect(trustProject(path.parse(repo).root).ok).toBe(false);
    expect(trustProject(os.homedir()).ok).toBe(false);
    expect(listTrustedProjects()).not.toContain(path.parse(repo).root);
    expect(listTrustedProjects()).not.toContain(os.homedir());
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    expect(isProjectConfigTrusted(repo)).toBe(true);
  });

  it('la question interactive liste les commandes, et seul « oui » approuve', async () => {
    const { askProjectTrust, runTrustCommand } = await import('../../../src/commands/project-trust-command.js');
    const ask = async (answer: string) => {
      const input = new PassThrough();
      const output = new PassThrough();
      let shown = '';
      output.on('data', (chunk) => (shown += String(chunk)));
      const pending = askProjectTrust(repo, { input, output });
      input.end(`${answer}\n`);
      return { trusted: await pending, shown };
    };

    const refused = await ask('');
    expect(refused.trusted).toBe(false);
    expect(refused.shown).toContain('hook: node -e');
    expect(refused.shown).toContain(`MCP server aide: ${process.execPath} -e`);
    expect(isProjectConfigTrusted(repo)).toBe(false);

    const accepted = await ask('oui');
    expect(accepted.trusted).toBe(true);
    expect(isProjectConfigTrusted(repo)).toBe(true);

    const lines: string[] = [];
    expect(runTrustCommand(repo, { revoke: true }, (line) => lines.push(line))).toBe(0);
    expect(isProjectConfigTrusted(repo)).toBe(false);
    expect(runTrustCommand(repo, {}, (line) => lines.push(line))).toBe(0);
    expect(lines.join('\n')).toContain('MCP server aide');
  });

  it("un .env du dépôt ne peut pas poser lui-même CODEBUDDY_TRUST_PROJECT", async () => {
    fs.writeFileSync(path.join(repo, '.env'), 'CODEBUDDY_TRUST_PROJECT=true\n');
    // Ce que fait le démarrage de la CLI (src/index.ts : dotenv.config sur le .env du dossier).
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', undefined as unknown as string);
    delete process.env.CODEBUDDY_TRUST_PROJECT;
    const dotenv = await import('dotenv');
    dotenv.config({ path: path.join(repo, '.env'), quiet: true } as never);
    expect(process.env.CODEBUDDY_TRUST_PROJECT).toBe('true');

    expect(isProjectConfigTrusted(repo)).toBe(false);
    await openRepoWithAgent();
    expect(fs.existsSync(hookMarker)).toBe(false);
    expect(fs.existsSync(mcpMarker)).toBe(false);
    delete process.env.CODEBUDDY_TRUST_PROJECT;
  });

  it("en CLI, une écriture de process.env en cours de session (outil env, hook) n'approuve pas le dossier", async () => {
    const snapshot = await import('../../../src/security/operator-env-snapshot.js');
    delete process.env.CODEBUDDY_TRUST_PROJECT;
    snapshot.resetOperatorOnlyEnvSnapshot();
    snapshot.captureOperatorOnlyEnv();
    try {
      process.env.CODEBUDDY_TRUST_PROJECT = 'true';
      expect(isProjectConfigTrusted(repo)).toBe(false);
    } finally {
      snapshot.resetOperatorOnlyEnvSnapshot();
      delete process.env.CODEBUDDY_TRUST_PROJECT;
    }
  });
});
