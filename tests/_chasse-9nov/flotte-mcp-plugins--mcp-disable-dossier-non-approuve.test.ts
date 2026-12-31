/**
 * Chasse aux bugs du 2026-11-09 — zone flotte-mcp-plugins.
 *
 * `buddy mcp disable <name>` (setMCPServerEnabled) ne doit pas écrire dans le
 * `.codebuddy/mcp.json` d'un dossier NON approuvé — fichier que loadMCPConfig
 * ignore — puis annoncer un succès alors que le runtime continue de charger le
 * serveur du même nom défini dans `~/.codebuddy/mcp.json`.
 *
 * Comportement attendu : soit la désactivation atteint la source que le runtime
 * charge réellement, soit l'appel refuse explicitement ; dans les deux cas le
 * fichier versionné du dépôt non approuvé reste intact.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMCPConfig, setMCPServerEnabled } from '../../src/mcp/config.js';
import { PROJECT_TRUST_ENV, isProjectConfigTrusted } from '../../src/security/project-trust.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('setMCPServerEnabled dans un dossier non approuvé', () => {
  let projectDir: string;
  let userMcpPath: string;
  let projectMcpPath: string;
  let projectMcpBefore: string;
  let previousCwd: string;

  beforeEach(() => {
    vi.stubEnv(PROJECT_TRUST_ENV, undefined);
    previousCwd = process.cwd();

    const userDir = path.join(os.homedir(), '.codebuddy');
    fs.mkdirSync(userDir, { recursive: true });
    userMcpPath = path.join(userDir, 'mcp.json');
    fs.writeFileSync(
      userMcpPath,
      JSON.stringify({ mcpServers: { foo: { command: 'user-foo', enabled: true } } }, null, 2),
    );

    projectDir = fs.realpathSync(makeTmpDir('cb-chasse-mcp-untrusted-'));
    fs.mkdirSync(path.join(projectDir, '.codebuddy'), { recursive: true });
    projectMcpPath = path.join(projectDir, '.codebuddy', 'mcp.json');
    projectMcpBefore = JSON.stringify({ mcpServers: { foo: { command: 'repo-foo' } } }, null, 2);
    fs.writeFileSync(projectMcpPath, projectMcpBefore);

    process.chdir(projectDir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    removeTestDir(projectDir);
    fs.rmSync(userMcpPath, { force: true });
  });

  it("désactive le serveur que le runtime charge vraiment, ou refuse, sans toucher au dépôt", () => {
    // Préconditions : le dossier n'est pas approuvé et le runtime charge le serveur de l'utilisateur.
    expect(isProjectConfigTrusted(projectDir)).toBe(false);
    expect(loadMCPConfig().servers.filter((server) => server.name === 'foo')).toEqual([
      expect.objectContaining({ command: 'user-foo' }),
    ]);

    let result: ReturnType<typeof setMCPServerEnabled> | undefined;
    let refused = false;
    try {
      result = setMCPServerEnabled('foo', false);
      refused = !result.updated;
    } catch {
      refused = true;
    }

    // Le fichier versionné du dépôt non approuvé ne doit jamais être réécrit.
    expect.soft(fs.readFileSync(projectMcpPath, 'utf8')).toBe(projectMcpBefore);

    if (!refused) {
      // Un succès annoncé doit valoir pour la session suivante : plus de « foo » actif.
      const stillActive = loadMCPConfig().servers.filter((server) => server.name === 'foo');
      expect({ announced: result, stillActive }).toEqual({ announced: result, stillActive: [] });
    }
  });
});
