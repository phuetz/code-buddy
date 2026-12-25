import { beforeEach, describe, it, expect } from 'vitest';
import { BM25Index, ToolSearchTool, initToolSearchIndex } from '../../src/tools/tool-search.js';

import { TOOL_METADATA } from '../../src/tools/metadata.js';
import { TOOL_ALIASES } from '../../src/tools/registry/tool-alias-map.js';

describe('tool discovery contracts', () => {
  it('finds compound names, accented words, non-Latin names and exact identifiers', () => {
    const index = new BM25Index();
    index.index([
      { name: 'mcp__repo__readFile', description: 'Lire un fichier accentué' },
      { name: 'mémoire_検索', description: 'Retrouver les décisions' },
      { name: 'other', description: 'read file read file read file' },
    ]);
    expect(index.search('read file')[0]?.name).toBe('mcp__repo__readFile');
    expect(index.search('lire fichier')[0]?.name).toBe('mcp__repo__readFile');
    expect(index.search('accentue')[0]?.name).toBe('mcp__repo__readFile');
    expect(index.search('検索')[0]?.name).toBe('mémoire_検索');
    expect(index.search('mémoire_検索')[0]?.name).toBe('mémoire_検索');
  });
  it('rebuilds without stale terms or duplicate tools and uses a bounded limit', () => {
    const index = new BM25Index();
    index.index([{ name: 'old', description: 'obsolete' }]);
    index.index([{ name: 'new', description: 'read' }, { name: 'new', description: 'read file' }]);
    expect(index.search('obsolete')).toEqual([]);
    expect(index.search('read', Infinity)).toHaveLength(1);
    expect(index.search('read read')).toEqual(index.search('read'));
  });
  it('returns executable schemas as structured data and rejects malformed arguments', async () => {
    const parameters = { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] };
    initToolSearchIndex([{ name: 'view_file', description: 'Read a file', parameters }]);
    const tool = new ToolSearchTool();
    const result = await tool.execute({ query: 'view file' });
    expect(result.data).toMatchObject({ names: ['view_file'], tools: [{ name: 'view_file', parameters }] });
    expect((await tool.execute({ query: 9 })).success).toBe(false);
    expect((await tool.execute({ query: 'file', max_results: -1 })).success).toBe(false);
  });
  it('uses a request-scoped catalog instead of another agent singleton index', async () => {
    initToolSearchIndex([{ name: 'private_other_agent', description: 'secret tool' }]);
    const result = await new ToolSearchTool().execute({ query: 'secret' }, { cwd: '/tmp', extra: { toolSearchCatalog: [{ name: 'local_secret', description: 'secret reader' }] } });
    expect(result.data).toMatchObject({ names: ['local_secret'] });
    expect(result.output).not.toContain('private_other_agent');
  });

  it('handles French query equivalents and paraphrases (voir, contenu, consulter, ouvrir)', async () => {
    initToolSearchIndex([
      { name: 'view_file', description: 'Read the contents of a text file' },
      { name: 'search', description: 'Search for a string or regular expression in workspace files' },
      { name: 'list_directory', description: 'List files and directories in a folder' },
      { name: 'git_status', description: 'Show changes staged and unstaged in the git repository' },
      { name: 'run_tests', description: 'Run the tests for a specified file' },
    ]);
    const tool = new ToolSearchTool();

    const rVoir = await tool.execute({ query: 'voir le contenu' });
    expect(rVoir.success).toBe(true);
    expect((rVoir.data as { names: string[] }).names[0]).toBe('view_file');

    const rConsulter = await tool.execute({ query: 'consulter un fichier' });
    expect(rConsulter.success).toBe(true);
    expect((rConsulter.data as { names: string[] }).names[0]).toBe('view_file');

    const rOuvrir = await tool.execute({ query: 'ouvrir un fichier' });
    expect(rOuvrir.success).toBe(true);
    expect((rOuvrir.data as { names: string[] }).names[0]).toBe('view_file');

    const rDossier = await tool.execute({ query: 'afficher les dossiers' });
    expect(rDossier.success).toBe(true);
    expect((rDossier.data as { names: string[] }).names[0]).toBe('list_directory');

    const rRecherche = await tool.execute({ query: 'rechercher une expression' });
    expect(rRecherche.success).toBe(true);
    expect((rRecherche.data as { names: string[] }).names[0]).toBe('search');
  });
});

describe('ToolSearchTool & BM25 ranking — French equivalences and query paraphrases', () => {
  beforeEach(() => {
    initToolSearchIndex(
      TOOL_METADATA.map((entry) => ({
        name: entry.name,
        description: entry.description,
        keywords: entry.keywords,
      })),
    );
  });

  it('"voir le contenu" returns a view_file reader as top result', async () => {
    const tool = new ToolSearchTool();
    const result = await tool.execute({ query: 'voir le contenu' });

    expect(result.success).toBe(true);
    const data = result.data as { names?: string[] };
    expect(data?.names).toBeDefined();
    // The newer catalog includes Hermes aliases; resolve exactly as the registry does.
    const first = data.names![0]!;
    expect(TOOL_ALIASES[first] ?? first).toBe('view_file');
  });

  it('ranks French reading paraphrases appropriately', async () => {
    const tool = new ToolSearchTool();

    const r1 = await tool.execute({ query: 'lire un fichier' });
    expect(r1.success).toBe(true);
    const names1 = (r1.data as { names: string[] }).names;
    expect(names1.slice(0, 3)).toEqual(expect.arrayContaining(['view_file']));

    const r2 = await tool.execute({ query: 'afficher le contenu du code' });
    expect(r2.success).toBe(true);
    const names2 = (r2.data as { names: string[] }).names;
    expect(names2.slice(0, 2)).toContain('view_file');
  });

  it('ranks French search and navigation paraphrases appropriately', async () => {
    const tool = new ToolSearchTool();

    const rSearch = await tool.execute({ query: 'chercher du texte dans le projet' });
    expect(rSearch.success).toBe(true);
    const namesSearch = (rSearch.data as { names: string[] }).names;
    expect(namesSearch.slice(0, 3)).toEqual(expect.arrayContaining(['search']));

    const rList = await tool.execute({ query: 'lister le contenu du répertoire' });
    expect(rList.success).toBe(true);
    const namesList = (rList.data as { names: string[] }).names;
    expect(namesList.slice(0, 3)).toEqual(expect.arrayContaining(['list_directory']));

    const rSym = await tool.execute({ query: 'trouver un symbole ou une fonction' });
    expect(rSym.success).toBe(true);
    const namesSym = (rSym.data as { names: string[] }).names;
    expect(namesSym.slice(0, 3)).toContain('find_symbols');
  });

  it('ranks French editing and execution paraphrases appropriately', async () => {
    const tool = new ToolSearchTool();

    const rEdit = await tool.execute({ query: 'modifier et remplacer du texte' });
    expect(rEdit.success).toBe(true);
    const namesEdit = (rEdit.data as { names: string[] }).names;
    expect(namesEdit.slice(0, 3)).toContain('str_replace_editor');

    const rExec = await tool.execute({ query: 'lancer et exécuter une commande terminal' });
    expect(rExec.success).toBe(true);
    const namesExec = (rExec.data as { names: string[] }).names;
    expect(namesExec.slice(0, 3)).toContain('bash');
  });

  it('does not degrade standard English query rankings', async () => {
    const tool = new ToolSearchTool();

    const r1 = await tool.execute({ query: 'view file' });
    expect((r1.data as { names: string[] }).names[0]).toBe('view_file');

    const r2 = await tool.execute({ query: 'stock quote' });
    expect((r2.data as { names: string[] }).names[0]).toBe('stock_quote');

    const r3 = await tool.execute({ query: 'replace text in file' });
    expect(['str_replace_editor', 'patch']).toContain((r3.data as { names: string[] }).names[0]);
    expect((r3.data as { names: string[] }).names.slice(0, 2)).toEqual(expect.arrayContaining(['str_replace_editor', 'patch']));
  });

  it('handles accent normalization gracefully', () => {
    const index = new BM25Index();
    index.index([
      { name: 'mem_tool', description: 'Gère la mémoire et les souvenirs', keywords: ['mémoire', 'souvenir'] },
      { name: 'other_tool', description: 'Other utility', keywords: ['misc'] },
    ]);

    const resultsWithAccent = index.search('mémoire');
    expect(resultsWithAccent.length).toBeGreaterThan(0);
    expect(resultsWithAccent[0].name).toBe('mem_tool');

    const resultsWithoutAccent = index.search('memoire');
    expect(resultsWithoutAccent.length).toBeGreaterThan(0);
    expect(resultsWithoutAccent[0].name).toBe('mem_tool');
  });
});
