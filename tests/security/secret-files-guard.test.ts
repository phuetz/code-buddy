/**
 * Bloquant n°1 de l'audit sécurité 2.3.0 : la liste blanche d'isolation
 * laissait les outils de l'agent lire ~/.codebuddy/codex-auth.json (jetons
 * OAuth) et les autres fichiers d'identifiants, sans confirmation.
 *
 * Chaque outil tente ici de lire le fichier de jeton d'un HOME ISOLÉ fabriqué
 * (dossier temporaire unique, faux jetons) : refus attendu. Les usages
 * légitimes (config non secrète) continuent de marcher.
 */
import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

const QA = await vi.hoisted(async () => {
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { mkdtempSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'securite-2-3-0-'));
  const home = join(root, 'home');
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  // Must be set before any module computes os.homedir() at import time.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEBUDDY_ALLOW_SECRET_FILE_READ;
  return { root, home, work: join(root, 'work'), previousHome, previousUserProfile };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  WorkspaceIsolation,
  getWorkspaceIsolation,
  resetWorkspaceIsolation,
} from '../../src/workspace/workspace-isolation.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { SearchTool } from '../../src/tools/search.js';
import { validateCommand } from '../../src/tools/bash/command-validator.js';
import { classifySecretPath } from '../../src/security/secret-files.js';
import { OcrExtractTool } from '../../src/tools/registry/vision-tools.js';
import {
  wirePeerToolBridge,
  unwirePeerToolBridge,
  _unwireForTests,
} from '../../src/fleet/peer-tool-bridge.js';
import {
  dispatchPeerRequest,
  _resetPeerRpcForTests,
  type PeerMethodContext,
} from '../../src/server/websocket/peer-rpc.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { getToolRegistry } from '../../src/tools/registry.js';

const FAKE_TOKEN = 'FAKE-OAUTH-TOKEN-qa-securite-2-3-0';
const links = canCreateSymlink();
const HOME = QA.home;
const CB = path.join(HOME, '.codebuddy');
const TOKEN_FILE = path.join(CB, 'codex-auth.json');
const WORK = QA.work;

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

beforeAll(() => {
  write(TOKEN_FILE, JSON.stringify({ access_token: FAKE_TOKEN, refresh_token: FAKE_TOKEN }));
  write(path.join(CB, 'server.env'), `JWT_SECRET=${FAKE_TOKEN}\n`);
  write(path.join(CB, 'mcp-tokens.json'), JSON.stringify({ t: FAKE_TOKEN }));
  write(path.join(CB, 'xai-auth.json'), JSON.stringify({ t: FAKE_TOKEN }));
  write(path.join(CB, 'skill-signing', 'key.pem'), `-----BEGIN PRIVATE KEY-----\n${FAKE_TOKEN}\n`);
  write(path.join(CB, 'settings.json'), JSON.stringify({ model: 'qa-model' }));
  write(path.join(CB, 'provider-health.json'), JSON.stringify({ ok: true }));
  write(path.join(CB, 'models', 'buddy-memory', 'tokenizer.json'), '{"vocab":{}}');
  write(path.join(WORK, 'README.md'), `# projet\nclé publique ${FAKE_TOKEN.slice(0, 4)}\n`);
  write(path.join(WORK, 'deploy', 'prod.env'), `API_KEY=${FAKE_TOKEN}\n`);
  write(path.join(WORK, '.env.example'), 'API_KEY=\n');
  write(path.join(WORK, '.env'), `API_KEY=${FAKE_TOKEN}\n`);
  write(path.join(WORK, '.env.staging'), `API_KEY=${FAKE_TOKEN}\n`);
  write(path.join(WORK, 'server.pem'), '-----BEGIN PRIVATE KEY-----\nFAKE-WORKSPACE-PEM\n');
  write(path.join(WORK, 'notes.md'), 'mention PUBLIC-SEARCH-MARKER dans un fichier ordinaire\n');
  if (links) {
    fs.symlinkSync(TOKEN_FILE, path.join(WORK, 'innocent.txt'));
    fs.mkdirSync(path.join(WORK, 'cfg'), { recursive: true });
    fs.symlinkSync(TOKEN_FILE, path.join(WORK, 'cfg', 'data.json'));
  }
});

afterAll(() => {
  fs.rmSync(QA.root, { recursive: true, force: true });
  if (QA.previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = QA.previousHome;
  if (QA.previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = QA.previousUserProfile;
});

afterEach(() => {
  delete process.env.CODEBUDDY_ALLOW_SECRET_FILE_READ;
  resetWorkspaceIsolation();
});

describe('HOME isolé', () => {
  it('le test tourne bien sur le HOME fabriqué, jamais sur le vrai', () => {
    expect(fs.realpathSync(os.homedir())).toBe(fs.realpathSync(HOME));
    expect(process.env.USERPROFILE).toBe(HOME);
    expect(path.dirname(QA.root)).toBe(os.tmpdir());
    expect(HOME).toBe(path.join(QA.root, 'home'));
  });
});

describe('WorkspaceIsolation — la liste de refus passe avant la liste blanche', () => {
  const iso = () => new WorkspaceIsolation({ workspaceRoot: WORK, logBlockedAccess: false });

  it.each([
    TOKEN_FILE,
    path.join(CB, 'server.env'),
    path.join(CB, 'mcp-tokens.json'),
    path.join(CB, 'xai-auth.json'),
    path.join(CB, 'skill-signing', 'key.pem'),
  ])('refuse la lecture de %s', (file) => {
    const result = iso().validatePath(file, 'test read');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('secret_file');
  });

  it.each([
    path.join(CB, 'settings.json'),
    path.join(CB, 'provider-health.json'),
    path.join(CB, 'models', 'buddy-memory', 'tokenizer.json'),
  ])('laisse lire la configuration non secrète %s', (file) => {
    expect(iso().validatePath(file, 'test read').valid).toBe(true);
  });

  it("la liste blanche système est en lecture seule : écrire dans ~/.codebuddy ou dans le répertoire temporaire partagé est refusé", () => {
    const result = iso().validatePath(path.join(CB, 'settings.json'), 'test write', 'write');
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('read_only_path');
    // Audit 2.3.0 : le répertoire temporaire partagé n'est plus inscriptible hors projet.
    expect(iso().validatePath(path.join(os.tmpdir(), 'qa-ecriture.txt'), 'test write', 'write').valid).toBe(false);
  });

  it('refuse le jeton même quand le workspace EST le HOME', () => {
    const homeIso = new WorkspaceIsolation({ workspaceRoot: HOME, logBlockedAccess: false });
    expect(homeIso.validatePath(TOKEN_FILE).valid).toBe(false);
    expect(homeIso.validatePath(TOKEN_FILE, 'w', 'write').valid).toBe(false);
    expect(homeIso.validatePath(path.join(CB, 'settings.json')).valid).toBe(true);
  });

  it.skipIf(!links)('refuse un lien symbolique du workspace vers le jeton', () => {
    const result = iso().validatePath(path.join(WORK, 'innocent.txt'));
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('secret_file');
  });

  it('refuse le jeton même avec --allow-outside (isolation désactivée)', () => {
    const off = new WorkspaceIsolation({ workspaceRoot: WORK, enabled: false, logBlockedAccess: false });
    expect(off.validatePath(TOKEN_FILE).valid).toBe(false);
    expect(off.validatePath(path.join(CB, 'settings.json')).valid).toBe(true);
  });

  it("n'autorise la lecture qu'avec le consentement explicite de l'opérateur", () => {
    process.env.CODEBUDDY_ALLOW_SECRET_FILE_READ = 'true';
    expect(iso().validatePath(TOKEN_FILE).valid).toBe(true);
  });

  it('.env du projet : lecture refusée, modèle .env.example lisible, création autorisée', () => {
    expect(iso().validatePath(path.join(WORK, '.env')).valid).toBe(false);
    expect(iso().validatePath(path.join(WORK, '.env.example')).valid).toBe(true);
    expect(iso().validatePath(path.join(WORK, '.env'), 'create', 'write').valid).toBe(true);
  });
});

describe('view_file (TextEditorTool) sur le HOME isolé', () => {
  function editor(): TextEditorTool {
    getWorkspaceIsolation({ workspaceRoot: WORK, enabled: true });
    const tool = new TextEditorTool();
    tool.setBaseDirectory(WORK);
    return tool;
  }

  it('refuse de lire codex-auth.json et ne renvoie aucun octet du jeton', async () => {
    const result = await editor().view(TOKEN_FILE);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });

  it.skipIf(!links)('refuse de lire le jeton à travers un lien symbolique du projet', async () => {
    const result = await editor().view(path.join(WORK, 'innocent.txt'));
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });

  it('refuse le jeton même isolation coupée (repli VFS)', async () => {
    getWorkspaceIsolation({ workspaceRoot: WORK, enabled: false });
    const tool = new TextEditorTool();
    tool.setBaseDirectory(HOME);
    const result = await tool.view(TOKEN_FILE);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });

  it('lit toujours settings.json', async () => {
    const result = await editor().view(path.join(CB, 'settings.json'));
    expect(result.success).toBe(true);
    expect(result.output).toContain('qa-model');
  });

  it("refuse d'écraser settings.json par create (liste blanche en lecture seule)", async () => {
    const result = await editor().create(path.join(CB, 'settings.json'), '{"model":"pirate"}');
    expect(result.success).toBe(false);
    expect(fs.readFileSync(path.join(CB, 'settings.json'), 'utf-8')).toContain('qa-model');
  });
});

describe('search (ripgrep) sur un projet qui contient des secrets', () => {
  it("ne renvoie aucune ligne d'un fichier secret", async () => {
    const search = new SearchTool();
    search.setCurrentDirectory(WORK);
    const result = await search.search('FAKE-OAUTH', { searchType: 'text', includeHidden: true });
    expect(result.success).toBe(true);
    expect(result.output).not.toContain('prod.env');
    expect(result.output).not.toMatch(/data\.json|innocent\.txt|\.env\b/);
    expect(result.output).not.toContain(FAKE_TOKEN);
  });

  it('trouve toujours le fichier ordinaire', async () => {
    const search = new SearchTool();
    search.setCurrentDirectory(WORK);
    const result = await search.search('PUBLIC-SEARCH-MARKER', { searchType: 'text', includeHidden: true });
    expect(result.success).toBe(true);
    expect(result.output).toContain('notes.md');
  });

  it('ne recherche pas une clé PEM rangée dans le workspace', async () => {
    const search = new SearchTool();
    search.setCurrentDirectory(WORK);
    const result = await search.search('PRIVATE KEY', { searchType: 'text', includeHidden: true });
    expect(result.success).toBe(true);
    expect(result.output).not.toContain('FAKE-WORKSPACE-PEM');
    expect(result.output).not.toContain('server.pem');
  });

  it('retrouve .env.example sans exposer .env', async () => {
    const search = new SearchTool();
    search.setCurrentDirectory(WORK);
    const result = await search.search('API_KEY', { searchType: 'text', includeHidden: true });
    expect(result.success).toBe(true);
    expect(result.output).toContain('.env.example');
    expect(result.output).not.toMatch(/(?:^|\n)[^\n]*\/\.env:/);
    expect(result.output).not.toContain('.env.staging');
  });
});

describe('bash : le validateur voit ~, $HOME et ${HOME}', () => {
  it.each([
    'cat ~/.codebuddy/codex-auth.json',
    'cat $HOME/.codebuddy/codex-auth.json',
    'cat "${HOME}/.codebuddy/server.env"',
    `cat ${TOKEN_FILE}`,
    'cd ~/.codebuddy && cat codex-auth.json',
    'grep -r token ~/.codebuddy',
    'cat ~/.codebuddy/*.json',
    'base64 $HOME/.codebuddy/skill-signing/key.pem',
    'cat $HOME/.ssh/id_rsa',
    'cat ${HOME}/.aws/credentials',
    'cd ~/.codebuddy && cat server.env',
    'cd $HOME/.codebuddy/skill-signing && cat key.pem',
    'cd ~/.codebuddy && cat *.json',
    // Entering a private folder for another program is refused whatever it reads there,
    // like `cd ~/.codex; pwd` in known-commands.test.ts.
    'cd ~/.codebuddy && cat settings.json',
  ])('refuse « %s »', (command) => {
    expect(validateCommand(command).valid).toBe(false);
  });

  it.each([
    'cp .env.example .env',
    'echo $HOME',
    'npm test -- tests/security',
    'git status',
  ])('vérifie « %s » dans le shell par défaut', (command) => {
    const result = validateCommand(command);
    if (process.platform === 'win32' && command.startsWith('cp ')) {
      expect(result).toMatchObject({ valid: false, reason: expect.stringContaining('credential/secret') });
      expect(result.unknown).toBeUndefined();
    } else if (process.platform === 'win32' && command === 'echo $HOME') {
      expect(result).toMatchObject({ valid: false, unknown: true });
    } else expect(result).toEqual(expect.objectContaining({ valid: true }));
  });

  // Outside `cd ~`, a tilde is not a known form: it asks for a local decision, it is not a secret
  // (docs/securite/commandes.md).
  it.each(['cat ~/.codebuddy/settings.json', 'ls ~/.codebuddy'])('demande un accord pour « %s »', (command) => {
    expect(validateCommand(command)).toMatchObject({ valid: false, unknown: true });
  });
});

describe('lecture d’images (ocr_extract)', () => {
  it('refuse de passer le jeton au moteur OCR', async () => {
    const result = await new OcrExtractTool().execute({ image_path: TOKEN_FILE });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/credential\/secret file/);
  });
});

describe('peer.tool.invoke avec une racine exposée = HOME', () => {
  const ctx: PeerMethodContext = {
    connectionId: 'peer-qa',
    scopes: ['*'],
    traceId: 'trace-qa',
    depth: 0,
  };

  afterEach(() => {
    unwirePeerToolBridge();
    _unwireForTests();
    delete process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT;
    delete process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST;
    vi.restoreAllMocks();
  });

  async function invoke(tool: string, args: Record<string, unknown>) {
    vi.spyOn(getToolRegistry(), 'isFleetSafe').mockReturnValue(true);
    vi.spyOn(PolicyEngine.getInstance(), 'evaluate').mockReturnValue({ decision: 'allow', reason: 'Allowed' });
    _resetPeerRpcForTests();
    process.env.CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT = HOME;
    process.env.CODEBUDDY_PEER_TOOL_ALLOWLIST = 'view_file,search';
    wirePeerToolBridge();
    return dispatchPeerRequest({ id: `req-${tool}`, method: 'peer.tool.invoke', params: { tool, args } }, ctx);
  }

  it('view_file du jeton : refus', async () => {
    const res = await invoke('view_file', { file_path: '.codebuddy/codex-auth.json' });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(FAKE_TOKEN);
  });

  it('search ciblant le fichier du jeton : refus', async () => {
    const res = await invoke('search', { query: 'access_token', path: '.codebuddy/codex-auth.json' });
    expect(res.ok).toBe(false);
    expect(JSON.stringify(res)).not.toContain(FAKE_TOKEN);
  });

  it('search sur le dossier ne renvoie aucune ligne de key.pem', async () => {
    const res = await invoke('search', { query: FAKE_TOKEN, path: '.codebuddy/skill-signing' });
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).not.toContain(FAKE_TOKEN);
  });

  it('view_file de settings.json : autorisé', async () => {
    const res = await invoke('view_file', { file_path: '.codebuddy/settings.json' });
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).toContain('qa-model');
  });
});

describe('classifySecretPath — ce qui n’est pas un secret', () => {
  it.each(['keybindings.json', 'authored-tools.json', 'trusted-keys.json', 'tokenizer.json', 'provider-health.json'])(
    '%s sous ~/.codebuddy reste lisible',
    (name) => {
      expect(classifySecretPath(path.join(CB, name)).secret).toBe(false);
    },
  );
});

describe('ShellEnvPolicy — noms de jetons que le motif ne voyait pas (constat 5)', () => {
  it('retire GH_PAT, OTEL_EXPORTER_OTLP_HEADERS et un proxy avec mot de passe', async () => {
    const { ShellEnvPolicy } = await import('../../src/security/shell-env-policy.js');
    const env = new ShellEnvPolicy().buildEnv({
      PATH: '/usr/bin',
      GH_PAT: FAKE_TOKEN,
      GITHUB_PAT: FAKE_TOKEN,
      OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${FAKE_TOKEN}`,
      HTTPS_PROXY: `http://qa:${FAKE_TOKEN}@proxy.invalid:3128`,
      HTTP_PROXY: 'http://proxy.invalid:3128',
    });
    expect(JSON.stringify(env)).not.toContain(FAKE_TOKEN);
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HTTP_PROXY).toBe('http://proxy.invalid:3128');
  });
});

describe('outils de lecture hors VFS (contre-revue)', () => {
  it('csv_preview refuse le jeton', async () => {
    const { CsvPreviewTool } = await import('../../src/tools/csv-preview-tool.js');
    const result = await new CsvPreviewTool().execute({ file: TOKEN_FILE });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });

  it('diff_files refuse deux fichiers d’identifiants sous ~/.codebuddy', async () => {
    const { DiffFilesTool } = await import('../../src/tools/diff-files-tool.js');
    const result = await new DiffFilesTool().execute({ root: CB, left: 'codex-auth.json', right: 'xai-auth.json' });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
  });

  it('diff_files compare toujours deux fichiers ordinaires', async () => {
    const { DiffFilesTool } = await import('../../src/tools/diff-files-tool.js');
    const result = await new DiffFilesTool().execute({ root: WORK, left: 'README.md', right: 'notes.md' });
    expect(result.success).toBe(true);
  });

  it('delegate_agent refuse de confier le jeton à un agent spécialisé', async () => {
    const { createDelegateAgentTools } = await import('../../src/tools/registry/delegate-agent-tools.js');
    const tool = createDelegateAgentTools()[0]!;
    const result = await tool.execute({ agent: 'excel', action: 'read', filePath: TOKEN_FILE }, { cwd: WORK } as never);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/credential\/secret file/);
  });
});
