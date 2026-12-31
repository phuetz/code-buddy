/**
 * C1 (2026-11-16) : le cache de SearchTool est cloisonné par dossier canonique,
 * et la sortie est paginée (chemin:ligne, extrait borné, total, suite).
 * Vrais dossiers jetables, vrai ripgrep : aucun mock de child_process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SearchTool } from '../../src/tools/search.js';
import { loadSearchOutputConfig } from '../../src/config/search-output-data.js';
import { getConfigManager, resetConfigManager } from '../../src/config/toml-config.js';
import { SEARCH_CONFIG } from '../../src/config/constants.js';

const OUTPUT = loadSearchOutputConfig();
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('SearchTool : cache cloisonné par dossier', () => {
  let root: string;
  let dirA: string;
  let dirB: string;
  let tool: SearchTool;

  beforeEach(() => {
    root = makeTmpDir('cb-c1-search-');
    dirA = path.join(root, 'A');
    dirB = path.join(root, 'B');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    fs.writeFileSync(path.join(dirA, 'alpha.txt'), 'needle in A\n');
    fs.writeFileSync(path.join(dirB, 'beta.txt'), 'needle in B\n');
    tool = new SearchTool();
  });
  afterEach(() => removeTestDir(root));

  it('A puis B sur la même instance : B ne renvoie pas le résultat de A', async () => {
    tool.setCurrentDirectory(dirA);
    const a = await tool.search('needle', { searchType: 'text' });
    expect(a.output).toContain('alpha.txt');

    tool.setCurrentDirectory(dirB);
    const b = await tool.search('needle', { searchType: 'text' });
    expect(b.output).toContain('beta.txt');
    expect(b.output).not.toContain('alpha.txt');
    expect(b.output).not.toContain('[Cached result]');
  });

  it('A, B, retour à A : résultat de A, jamais celui de B', async () => {
    tool.setCurrentDirectory(dirA);
    await tool.search('needle', { searchType: 'text' });
    tool.setCurrentDirectory(dirB);
    await tool.search('needle', { searchType: 'text' });
    tool.setCurrentDirectory(dirA);
    const again = await tool.search('needle', { searchType: 'text' });
    expect(again.output).toContain('alpha.txt');
    expect(again.output).not.toContain('beta.txt');
  });

  it('le cache reste utilisé dans un même dossier (y compris via un lien symbolique)', async () => {
    const link = path.join(root, 'link-to-A');
    fs.symlinkSync(dirA, link);
    tool.setCurrentDirectory(dirA);
    const first = await tool.search('needle', { searchType: 'text' });
    expect(first.output).not.toContain('[Cached result]');
    const second = await tool.search('needle', { searchType: 'text' });
    expect(second.output).toContain('[Cached result]');
    // même dossier canonique, autre orthographe : même entrée de cache
    tool.setCurrentDirectory(link);
    const third = await tool.search('needle', { searchType: 'text' });
    expect(third.output).toContain('alpha.txt');
    expect(third.output).toContain('[Cached result]');
  });

  it('un fichier modifié après changement de dossier et retour n’est pas servi périmé', async () => {
    tool.setCurrentDirectory(dirA);
    await tool.search('needle', { searchType: 'text' });
    tool.setCurrentDirectory(dirB);
    fs.writeFileSync(path.join(dirA, 'gamma.txt'), 'needle new\n');
    tool.setCurrentDirectory(dirA);
    const out = await tool.search('needle', { searchType: 'text' });
    expect(out.output).toContain('gamma.txt');
  });
});

describe('SearchTool : sortie paginée utile', () => {
  let root: string;
  let tool: SearchTool;

  beforeEach(() => {
    root = makeTmpDir('cb-c1-page-');
    tool = new SearchTool();
    tool.setCurrentDirectory(root);
  });
  afterEach(() => removeTestDir(root));

  it('affiche chemin:ligne et un extrait, le total et la suite possible', async () => {
    const total = OUTPUT.pageSize + 5;
    for (let i = 0; i < total; i++) {
      fs.writeFileSync(path.join(root, `f${String(i).padStart(3, '0')}.ts`), `// l1\nconst value${i} = 'needle';\n`);
    }
    const page1 = await tool.search('needle', { searchType: 'text' });
    expect(page1.output).toMatch(/f\d{3}\.ts:2: const value\d+ = 'needle';/);
    expect(page1.output).toContain(`${total} matches`);
    expect(page1.output).toContain(`offset=${OUTPUT.pageSize}`);

    const page2 = await tool.search('needle', { searchType: 'text', offset: OUTPUT.pageSize });
    const lines2 = page2.output!.split('\n').filter((l) => /\.ts:\d+:/.test(l));
    expect(lines2).toHaveLength(5);
    expect(page2.output).not.toContain('offset=');
  });

  it('borne la longueur d’un extrait', async () => {
    fs.writeFileSync(path.join(root, 'long.txt'), `needle ${'x'.repeat(OUTPUT.excerptMaxChars * 5)}\n`);
    const out = await tool.search('needle', { searchType: 'text' });
    const line = out.output!.split('\n').find((l) => l.includes('long.txt:1:'))!;
    expect(line.length).toBeLessThan(OUTPUT.excerptMaxChars + 40);
    expect(line).toContain('…');
  });

  it('aucun extrait d’un fichier d’identifiants ne sort (texte ni « both »)', async () => {
    fs.writeFileSync(path.join(root, '.env'), 'API_TOKEN=needle-SECRET-VALUE-123\n');
    fs.mkdirSync(path.join(root, '.ssh'));
    fs.writeFileSync(path.join(root, '.ssh', 'id_rsa'), 'needle-PRIVATE-KEY-456\n');
    fs.writeFileSync(path.join(root, 'ok.txt'), 'needle public\n');
    for (const searchType of ['text', 'both'] as const) {
      const out = await tool.search('needle', { searchType, includeHidden: true });
      expect(out.output).toContain('ok.txt:1:');
      expect(out.output).not.toContain('SECRET-VALUE-123');
      expect(out.output).not.toContain('PRIVATE-KEY-456');
      const cached = await tool.search('needle', { searchType, includeHidden: true });
      expect(cached.output).toContain('[Cached result]');
      expect(cached.output).not.toContain('SECRET-VALUE-123');
      expect(cached.output).not.toContain('PRIVATE-KEY-456');
    }
  });
});

describe('chaîne réelle : outil `search` du registre', () => {
  it('deux dossiers via context.cwd + offset transmis jusqu’à la page suivante', async () => {
    const { UnifiedSearchTool } = await import('../../src/tools/registry/search-tools.js');
    const root = makeTmpDir('cb-c1-chain-');
    try {
      const a = path.join(root, 'A');
      const b = path.join(root, 'B');
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(a, `a${i}.txt`), 'needle\n');
      fs.writeFileSync(path.join(b, 'b.txt'), 'needle\n');
      const tool = new UnifiedSearchTool();
      const ra = await tool.execute({ query: 'needle', search_type: 'text', max_results: 2 }, { cwd: a });
      expect(ra.output).toContain('offset=2');
      const ra2 = await tool.execute({ query: 'needle', search_type: 'text', max_results: 2, offset: 2 }, { cwd: a });
      expect(ra2.output).toMatch(/a\d\.txt:1: needle/);
      expect(ra2.output).not.toContain('offset=');
      const rb = await tool.execute({ query: 'needle', search_type: 'text' }, { cwd: b });
      expect(rb.output).toContain('b.txt:1:');
      expect(rb.output).not.toMatch(/a\d\.txt/);
    } finally {
      removeTestDir(root);
    }
  });
});

describe('SearchTool : bornes et exhaustivité annoncées', () => {
  let root: string;
  let tool: SearchTool;

  beforeEach(() => {
    root = makeTmpDir('cb-c1-bounds-');
    tool = new SearchTool();
    tool.setCurrentDirectory(root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigManager();
    removeTestDir(root);
  });

  it('recherche de noms : total réel et pages suivantes malgré une petite taille de page', async () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `needle-${i}.txt`), 'x\n');
    const p1 = await tool.search('needle', { searchType: 'files', maxResults: 2 });
    expect(p1.output).toContain('showing 1-2 of 5');
    expect(p1.output).toContain('offset=2');
    const p2 = await tool.search('needle', { searchType: 'files', maxResults: 2, offset: 2 });
    expect(p2.output).toContain('showing 3-4 of 5');
    const p3 = await tool.search('needle', { searchType: 'files', maxResults: 2, offset: 4 });
    expect(p3.output).toContain('showing 5-5 of 5');
    expect(p3.output).not.toContain('offset=');
  });

  it('mode both : un fichier trouvé par son nom ET son contenu n’est compté qu’une fois', async () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `needle-${i}.txt`), 'needle content\n');
    const out = await tool.search('needle', { searchType: 'both' });
    expect(out.output).toContain('5 matches in 5 files');
    expect(out.output).not.toContain('file names');
    expect(out.output).toContain('of 5)');
  });

  it('offset égal ou supérieur au total : fin de liste cohérente, jamais « showing 6-5 »', async () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), 'needle\n');
    for (const offset of [5, 999]) {
      const out = await tool.search('needle', { searchType: 'text', offset });
      expect(out.output).toContain(`No results at offset=${offset}`);
      expect(out.output).toContain('ends at 5');
      expect(out.output).not.toMatch(/showing \d+-\d+/);
    }
    const last = await tool.search('needle', { searchType: 'text', offset: 4 });
    expect(last.output).toContain('showing 5-5 of 5');
  });

  it('sortie ripgrep au-delà du plafond de capture : troncature annoncée, total non présenté comme exhaustif', async () => {
    // Dépasser le plafond par les octets de chaque ligne, sans transformer
    // ce contrat de troncature en benchmark de milliers de classifications.
    fs.writeFileSync(path.join(root, 'large.txt'), ('needle ' + 'x'.repeat(100 * 1024) + '\n').repeat(60));
    const out = await tool.search('needle', { searchType: 'text' });
    expect(out.output).toContain('exceeded the capture limit');
    expect(out.output).toContain('lower bound');
  });

  it('une sortie complète n’affiche aucune note de troncature', async () => {
    fs.writeFileSync(path.join(root, 'small.txt'), 'needle\n');
    const out = await tool.search('needle', { searchType: 'text' });
    expect(out.output).not.toContain('Note:');
  });

  it('une première ligne au-delà du plafond ne devient jamais une preuve d’absence, même en cache', async () => {
    fs.writeFileSync(path.join(root, 'huge.txt'), 'needle ' + 'x'.repeat(6_000_000) + '\nneedle next\n');
    await expect(tool.searchText('needle')).rejects.toThrow(/capture limit/i);
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = await tool.search('needle', { searchType: 'text' });
      expect.soft(out.success).toBe(false);
      expect(out.output).toContain('exceeded the capture limit');
      expect(out.output).toContain('lower bound');
      expect(out.output).toContain('Narrow the search');
      expect(out.output).not.toContain('No results found');
      expect(out.output).not.toContain('last valid offset=-1');
      if (attempt > 0) expect(out.output).not.toContain('[Cached result]');
    }
  });

  it('plafond de noms de fichiers annoncé quand il est atteint (réglage utilisateur validé)', async () => {
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codebuddy', 'config.toml'), '[tool_config.search.settings]\nfileNameLimit = 3\n');
    vi.stubEnv('CODEBUDDY_HOME', home);
    vi.stubEnv('CODEBUDDY_CONFIG', path.join(home, '.codebuddy', 'config.toml'));
    resetConfigManager();
    const work = path.join(root, 'work');
    fs.mkdirSync(work);
    for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(work, `needle-${i}.txt`), 'x\n');
    tool.setCurrentDirectory(work);
    const out = await tool.search('needle', { searchType: 'files' });
    expect(out.output).toContain('of 3)');
    expect(out.output).toContain('capped at 3');
  });
});

describe('configuration de la sortie de recherche', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfigManager();
  });

  it('les défauts réutilisent la limite de recherche existante, sans nouvelle valeur', () => {
    const cfg = loadSearchOutputConfig();
    expect(cfg).toEqual({
      pageSize: SEARCH_CONFIG.MAX_RESULTS,
      excerptMaxChars: SEARCH_CONFIG.MAX_RESULTS,
      fileNameLimit: SEARCH_CONFIG.MAX_RESULTS,
    });
  });

  it('le TOML existant pilote la page, les extraits et le plafond de noms, sans fichier de surcharge séparé', async () => {
    const root = makeTmpDir('cb-c1-cfg-');
    try {
      const file = path.join(root, 'config.toml');
      fs.writeFileSync(file, '[tool_config.search.settings]\npageSize = 2\nexcerptMaxChars = 9\nfileNameLimit = 3\n');
      vi.stubEnv('CODEBUDDY_CONFIG', file);
      resetConfigManager();
      expect(loadSearchOutputConfig()).toEqual({ pageSize: 2, excerptMaxChars: 9, fileNameLimit: 3 });
      for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `needle-${i}.txt`), 'needle long text\n');
      const tool = new SearchTool();
      tool.setCurrentDirectory(root);
      const text = await tool.search('needle', { searchType: 'text' });
      expect(text.output).toContain('showing 1-2 of 5');
      expect(text.output).toContain(':1: needle lo…');
      const names = await tool.search('needle', { searchType: 'files' });
      expect(names.output).toContain('showing 1-2 of 3');
      expect(names.output).toContain('capped at 3');
      fs.writeFileSync(file, '[tool_config.search.settings]\nfileNameLimit = 6\n');
      resetConfigManager();
      const refreshed = await tool.search('needle', { searchType: 'files' });
      expect(refreshed.output).toContain('of 5)');
      expect(refreshed.output).not.toContain('[Cached result]');
    } finally {
      removeTestDir(root);
    }
  });

  it('une surcharge TOML partielle valide s’applique ; une table invalide est ignorée en entier', () => {
    const root = makeTmpDir('cb-c1-cfg-');
    try {
      const file = path.join(root, 'config.toml');
      vi.stubEnv('CODEBUDDY_CONFIG', file);
      resetConfigManager();
      const base = loadSearchOutputConfig();
      fs.writeFileSync(file, '[tool_config.search.settings]\npageSize = 7\n');
      resetConfigManager();
      expect(loadSearchOutputConfig()).toEqual({ ...base, pageSize: 7 });
      for (const invalid of ['excerptMaxChars = -1', 'unknownKey = 1', 'pageSize = 1.5', 'pageSize = "7"']) {
        fs.writeFileSync(file, `[tool_config.search.settings]\npageSize = 7\n${invalid}\n`);
        resetConfigManager();
        expect(loadSearchOutputConfig()).toEqual(base);
      }
      // Les profils passent par le même gestionnaire actif, pas un lecteur parallèle.
      fs.writeFileSync(file, '[profiles.short.tool_config.search.settings]\npageSize = 3\n');
      resetConfigManager();
      getConfigManager().applyProfile('short');
      expect(loadSearchOutputConfig()).toEqual({ ...base, pageSize: 3 });
    } finally {
      removeTestDir(root);
    }
  });
});
