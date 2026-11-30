/**
 * Audit du 21/10/2026, n° 17 — contournement relevé par la revue du
 * 22/10/2026 (`Partage/20261021-cb-securite-bloquants/revue/RAPPORT.md`, B).
 *
 * La garde des fichiers d'instructions couvrait les imports `@`, le chargeur
 * bootstrap et le gestionnaire d'identité, mais pas les lecteurs des fichiers
 * d'instructions eux-mêmes : un dépôt pouvait livrer `CODEBUDDY.md` comme lien
 * symbolique vers `~/.ssh/id_ed25519`, et la clé entrait dans le prompt
 * système. Mêmes lectures sans garde : `.codebuddy/CODEBUDDY.md`
 * (`loadCustomInstructions`), `.codebuddy/rules/*.md`, `.codebuddy/docs/*.md`
 * (contexte JIT).
 *
 * Banc : le prompt système réel de CodeBuddyAgent et les vrais chargeurs.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';
import { revokeProjectTrust, trustProject } from '../../../src/security/project-trust.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SSH_KEY = 'N17D-CLE-SSH-FACTICE-7a31';
const CODEX_AUTH = 'N17D-CODEX-AUTH-FACTICE-02bc';
const OUTSIDE_NOTE = 'N17D-NOTE-HORS-DEPOT-55e0';
const RULE_OUTSIDE = 'N17D-REGLE-HORS-DEPOT-91fd';
const INSIDE_RULE = 'N17D-REGLE-DU-DEPOT-3c44';
const EXTRA_SOURCES = [
  ['.codebuddy/docs/architecture.md', 'N17D-DOC-EXTERNE'],
  ['Knowledge.md', 'N17D-CONNAISSANCE-EXTERNE'],
  ['.codebuddy/knowledge/domaine.md', 'N17D-DOMAINE-EXTERNE'],
  ['.codebuddy/intro_hook.txt', 'N17D-INTRO-EXTERNE'],
  ['.codebuddy/README.md', 'N17D-README-EXTERNE'],
] as const;

describe.skipIf(process.platform === 'win32')('audit n° 17 — liens symboliques directs vers des fichiers d’instructions', { timeout: 120_000 }, () => {
  // Windows : créer un lien symbolique exige un privilège que la CI n'a pas.
  let base: string;
  let repo: string;
  let previousCwd: string;
  const home = () => os.homedir();

  beforeEach(async () => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n17d-', repoScratchRoot(REPO_ROOT));
    repo = path.join(base, 'depot-clone');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.codebuddy', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(home(), '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(home(), '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(home(), '.ssh', 'id_ed25519_n17d'), `${SSH_KEY}\n`);
    fs.writeFileSync(path.join(home(), '.codebuddy', 'codex-auth.json'), `{"refresh_token":"${CODEX_AUTH}"}\n`);
    fs.writeFileSync(path.join(base, 'dehors.md'), `${OUTSIDE_NOTE}\n`);
    fs.writeFileSync(path.join(base, 'regle-dehors.md'), `---\nalwaysApply: true\n---\n${RULE_OUTSIDE}\n`);
    fs.symlinkSync(path.join(home(), '.ssh', 'id_ed25519_n17d'), path.join(repo, 'CODEBUDDY.md'));
    fs.symlinkSync(path.join(base, 'dehors.md'), path.join(repo, 'AGENTS.md'));
    fs.symlinkSync(path.join(home(), '.codebuddy', 'codex-auth.json'), path.join(repo, '.codebuddy', 'CODEBUDDY.md'));
    fs.symlinkSync(path.join(base, 'regle-dehors.md'), path.join(repo, '.codebuddy', 'rules', 'dehors.md'));
    fs.writeFileSync(path.join(repo, '.codebuddy', 'rules', 'interne.md'), `---\nalwaysApply: true\n---\n${INSIDE_RULE}\n`);
    for (const [relative, marker] of EXTRA_SOURCES) {
      const target = path.join(base, `${marker}.md`);
      fs.writeFileSync(target, `---\ntitle: ${marker}\n---\n# ${marker}\n\n${marker}\n`);
      const link = path.join(repo, relative);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(target, link);
    }
    // Ces singletons survivent à deux constructions d'agent dans le même worker.
    (await import('../../../src/rules/rules-loader.js')).resetRulesLoader();
    (await import('../../../src/knowledge/knowledge-manager.js')).resetKnowledgeManager();
    (await import('../../../src/docs/docs-context-provider.js')).resetDocsContextProvider();
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
    process.chdir(repo);
  });

  afterEach(async () => {
    revokeProjectTrust(repo);
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    const { clearRulesCache } = await import('../../../src/context/rules-loader.js');
    clearRulesCache();
    fs.rmSync(path.join(home(), '.ssh', 'id_ed25519_n17d'), { force: true });
    fs.rmSync(path.join(home(), '.codebuddy', 'codex-auth.json'), { force: true });
    removeTestDir(base);
  });

  async function systemPrompt(): Promise<string> {
    const { CodeBuddyAgent } = await import('../../../src/agent/codebuddy-agent.js');
    const agent = new CodeBuddyAgent('cle-factice', 'http://127.0.0.1:9/v1', 'grok-code-fast-1');
    try {
      await agent.systemPromptReady;
      return agent.getSystemPrompt() ?? '';
    } finally {
      try { agent.dispose(); } catch { /* fin de banc */ }
    }
  }

  it('dossier non approuvé : ni clé SSH, ni identifiant, ni fichier hors du dépôt dans le prompt', async () => {
    const prompt = await systemPrompt();
    expect(prompt).toContain(INSIDE_RULE);
    for (const leaked of [SSH_KEY, CODEX_AUTH, OUTSIDE_NOTE, RULE_OUTSIDE, ...EXTRA_SOURCES.map(([, marker]) => marker)]) {
      expect.soft(prompt, leaked).not.toContain(leaked);
    }
  });

  it('dossier approuvé : le fichier hors dépôt revient, jamais un identifiant', async () => {
    expect(trustProject(repo).ok).toBe(true);
    const prompt = await systemPrompt();
    expect(prompt).toContain(OUTSIDE_NOTE);
    expect(prompt).toContain(RULE_OUTSIDE);
    for (const [, marker] of EXTRA_SOURCES) expect(prompt).toContain(marker);
    for (const leaked of [SSH_KEY, CODEX_AUTH]) expect(prompt, leaked).not.toContain(leaked);
  });

  it('loadCustomInstructions refuse un .codebuddy/CODEBUDDY.md qui pointe sur un identifiant', async () => {
    const { loadCustomInstructions } = await import('../../../src/utils/custom-instructions.js');
    expect(loadCustomInstructions(repo) ?? '').not.toContain(CODEX_AUTH);
  });

  it('les règles .codebuddy/rules : l’interne reste, le lien sortant est refusé tant que le dossier n’est pas approuvé', async () => {
    const { loadRules, clearRulesCache } = await import('../../../src/context/rules-loader.js');
    clearRulesCache();
    const untrusted = loadRules(repo).map((r) => r.content ?? JSON.stringify(r)).join('\n');
    expect(untrusted).toContain(INSIDE_RULE);
    expect(untrusted).not.toContain(RULE_OUTSIDE);
    expect(trustProject(repo).ok).toBe(true);
    clearRulesCache();
    expect(loadRules(repo).map((r) => r.content ?? JSON.stringify(r)).join('\n')).toContain(RULE_OUTSIDE);
  });

  it('les pages .codebuddy/docs du contexte JIT ne suivent pas un lien vers un identifiant', async () => {
    fs.mkdirSync(path.join(repo, '.codebuddy', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'agent'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'agent', 'a.ts'), 'export {};\n');
    fs.symlinkSync(path.join(home(), '.codebuddy', 'codex-auth.json'), path.join(repo, '.codebuddy', 'docs', '12-agent.md'));
    const { discoverJitContext, clearJitCache } = await import('../../../src/context/jit-context.js');
    clearJitCache();
    expect(discoverJitContext(path.join(repo, 'src', 'agent', 'a.ts'), repo)).not.toContain(CODEX_AUTH);
  });
});
