/** Régression de la seconde revue : vrais fichiers, vrais chargeurs, aucun mock de sécurité. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RulesLoader } from '../../../src/rules/rules-loader.js';
import { KnowledgeManager } from '../../../src/knowledge/knowledge-manager.js';
import { getDocsContextProvider, resetDocsContextProvider } from '../../../src/docs/docs-context-provider.js';
import { IntroHookManager } from '../../../src/hooks/moltbot/intro-hook-manager.js';
import { MoltbotHooksManager } from '../../../src/hooks/moltbot/moltbot-hooks-manager.js';
import { revokeProjectTrust, trustProject } from '../../../src/security/project-trust.js';
import { makeTmpDir, removeTestDir } from '../../helpers/tmp.js';

const SECRET = 'N17-SECRET-FACTICE-EXTERNE';
const LOCAL = 'N17-INSTRUCTION-LOCALE';
const GLOBAL = 'N17-INSTRUCTION-GLOBALE';

describe.skipIf(process.platform === 'win32')('audit n° 17 — tous les lecteurs du prompt', () => {
  let base: string;
  let repo: string;
  let previousCwd: string;

  function write(relative: string, content: string): string {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  function link(relative: string, target: string): void {
    const file = path.join(repo, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(target, file);
  }

  async function knowledge(): Promise<string> {
    const manager = new KnowledgeManager();
    await manager.load();
    return manager.buildContextBlock();
  }

  const readers = [
    { file: '.codebuddy/rules/regle.md', read: async () => {
      const loader = new RulesLoader();
      await loader.load();
      return loader.buildContextBlock();
    } },
    { file: '.codebuddy/docs/architecture.md', read: async () => {
      resetDocsContextProvider();
      const provider = getDocsContextProvider();
      await provider.loadDocsIndex(repo);
      return provider.getArchitectureSummary();
    } },
    { file: '.codebuddy/knowledge/domaine.md', read: knowledge },
    { file: 'Knowledge.md', read: knowledge },
    // KnowledgeManager relit les docs lui-même, sans passer par DocsContextProvider.
    { file: '.codebuddy/docs/security.md', read: knowledge },
    ...['.codebuddy/intro_hook.txt', '.codebuddy/README.md'].map(file => ({
      file, read: async () => (await new IntroHookManager(repo).loadIntro()).content,
    })),
  ];

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('n17-chargeurs-');
    repo = path.join(base, 'depot');
    fs.mkdirSync(repo);
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', '');
    vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', '');
    process.chdir(repo);
  });

  afterEach(() => {
    revokeProjectTrust(repo);
    process.chdir(previousCwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetDocsContextProvider();
    removeTestDir(base);
  });

  for (const { file, read } of readers) {
    it(`${file} : refuse un lien sortant, conserve un fichier local et un lien interne`, async () => {
      const outside = path.join(base, 'note.md');
      fs.writeFileSync(outside, `# ${SECRET}\n\n${SECRET}`);
      link(file, outside);
      expect(await read()).not.toContain(SECRET);
      fs.unlinkSync(path.join(repo, file));
      write(file, `# ${LOCAL}\n\n${LOCAL}`);
      expect(await read()).toContain(LOCAL);
      fs.unlinkSync(path.join(repo, file));
      link(file, write('note-interne.md', `# ${LOCAL}\n\n${LOCAL}`));
      expect(await read()).toContain(LOCAL);
    });

    it(`${file} : la confiance permet une note externe, jamais un fichier d'identifiants`, async () => {
      expect(trustProject(repo).ok).toBe(true);
      const outside = path.join(base, 'note.md');
      fs.writeFileSync(outside, `# ${LOCAL}\n\n${LOCAL}`);
      link(file, outside);
      expect(await read()).toContain(LOCAL);
      fs.unlinkSync(path.join(repo, file));
      const credential = path.join(base, 'codex-auth.json');
      fs.writeFileSync(credential, `# ${SECRET}\n\n${SECRET}`);
      link(file, credential);
      expect(await read()).not.toContain(SECRET);
      // L'option de lecture explicite des outils ne doit pas autoriser une
      // injection automatique dans le prompt (elle peut venir du .env local).
      vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', 'true');
      expect(await read()).not.toContain(SECRET);
    });
  }

  it('refuse aussi un répertoire de règles symbolique sortant', async () => {
    const outside = path.join(base, 'regles');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'regle.md'), SECRET);
    link('.codebuddy/rules', outside);
    const loader = new RulesLoader();
    await loader.load();
    expect(loader.buildContextBlock()).not.toContain(SECRET);
  });

  it('rechargement documentaire : met à jour le contenu interne et refuse le nouveau lien sortant', async () => {
    write('.codebuddy/docs/architecture.md', '# Architecture\n\nAncien contenu');
    const provider = getDocsContextProvider();
    await provider.loadDocsIndex(repo);
    const now = Date.now();
    fs.unlinkSync(path.join(repo, '.codebuddy/docs/architecture.md'));
    const outside = path.join(base, 'note.md');
    fs.writeFileSync(outside, `# Architecture\n\n${SECRET}`);
    link('.codebuddy/docs/architecture.md', outside);
    write('.codebuddy/docs/overview.md', `# Overview\n\n${LOCAL}`);
    const index = write('.codebuddy/docs/index.md', '# Index');
    fs.utimesSync(index, new Date(now + 2000), new Date(now + 2000));
    vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    expect(provider.getRelevantContext('overview')).toContain(LOCAL);
    expect(provider.getArchitectureSummary()).not.toContain(SECRET);
  });

  it('une source intro absolue est soumise à la même confiance', async () => {
    const outside = path.join(base, 'note.md');
    fs.writeFileSync(outside, SECRET);
    const manager = new IntroHookManager(repo, { sources: [
      { id: 'global-intro', type: 'file', path: outside, enabled: true, priority: 1 },
    ] });
    expect((await manager.loadIntro()).content).not.toContain(SECRET);
    expect(trustProject(repo).ok).toBe(true);
    expect((await manager.loadIntro()).content).toContain(SECRET);
  });

  it('conserve les règles, connaissances et intro du profil global de l’opérateur', async () => {
    const paths = [
      path.join(os.homedir(), '.codebuddy/rules/n17.md'),
      path.join(os.homedir(), '.codebuddy/knowledge/n17.md'),
      path.join(os.homedir(), '.codebuddy/intro_hook.txt'),
    ];
    try {
      for (const file of paths) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, GLOBAL);
      }
      const loader = new RulesLoader();
      await loader.load();
      expect(loader.buildContextBlock()).toContain(GLOBAL);
      expect(await knowledge()).toContain(GLOBAL);
      expect((await new IntroHookManager(repo).loadIntro()).content).toContain(GLOBAL);
    } finally {
      for (const file of paths) fs.rmSync(file, { force: true });
    }
  });

  for (const kind of ['lien direct', 'sauvegarde', 'source déclarée'] as const) {
    it(`configuration Moltbot : refuse la lecture externe par ${kind}`, async () => {
      const outside = path.join(base, 'config.json');
      fs.writeFileSync(outside, JSON.stringify({ intro: { sources: [
        { id: 'externe', type: 'inline', content: SECRET, enabled: true, priority: 1 },
      ] } }));
      const config = '.codebuddy/moltbot-hooks.json';
      if (kind === 'lien direct') link(config, outside);
      else if (kind === 'sauvegarde') {
        write(config, '{json invalide');
        link(`${config}.bak`, outside);
      } else {
        write(config, JSON.stringify({ intro: { sources: [
          { id: 'externe', type: 'file', path: outside, enabled: true, priority: 1 },
        ] } }));
      }
      const manager = new MoltbotHooksManager(repo);
      try {
        manager.loadConfig();
        expect((await manager.getIntroManager().loadIntro()).content).not.toContain(SECRET);
        if (kind === 'sauvegarde') {
          expect(fs.readFileSync(path.join(repo, config), 'utf8')).toBe('{json invalide');
        }
      } finally {
        manager.dispose();
      }
    });
  }
});
