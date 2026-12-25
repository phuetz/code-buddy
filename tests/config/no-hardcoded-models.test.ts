import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareWithBaseline,
  countByFile,
  findCapabilityNumbers,
  findFixedProviderFallbacks,
  findModelLiterals,
  listSourceFiles,
  measure,
  parseBaseline,
  parseBaselines,
  tightenBaseline,
} from '../../scripts/check-no-hardcoded-models.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('garde des identifiants de modèles', () => {
  it('excludes provider identifiers and command operation names but retains model families', () => {
    const source = `const ids = ['kimi-coding', 'kimi-coding-cn', 'kimi-cn', 'minimax-cn', 'command-safe', 'command-network', 'command-system', 'command-destructive', 'command-routing.js', 'kimi-k3', 'minimax-m3', 'command-r', 'command-r-plus-v1:0', 'command-a-reasoning-08-2025'];`;
    expect(findModelLiterals('src/example.ts', source).map(item => item.value)).toEqual(['kimi-k3', 'minimax-m3', 'command-r', 'command-r-plus-v1:0', 'command-a-reasoning-08-2025']);
  });

  it.each(['gemma-4-9b-it', 'llama-3.3-70b-versatile', 'phi-4', 'mixtral-8x7b', 'codestral-latest', 'qwen-2.5-72b', 'qwq-32b'])(
    'détecte %s, écrit avec un tiret', name => expect(findModelLiterals('src/a.ts', `const m = '${name}';`)).toHaveLength(1));

  it.each([
    'command-a-vision-07-2025',
    'command-a-03-2025',
    'command-r-08-2024',
    'command-r-plus-08-2024',
    'command-r7b-12-2024',
    'kimi-latest',
    'command-r-plus-vnext',
    'command-a-reasoning-experimental',
  ])('détecte l’identifiant %s sans en tronquer le nom', (model) => {
    const source = `const model = ${JSON.stringify(model)};`;
    expect(findModelLiterals('src/example.ts', source).map(item => item.value)).toEqual([model]);
  });

  it.each([
    'command-safe', 'command-network', 'command-system', 'command-destructive',
    'command-routing.js', 'command-handler.js', 'command-validator', 'command-exists.js',
    'kimi-coding', 'kimi-coding-cn', 'kimi-cn', 'minimax-cn',
  ])('ignore le nom d’opération ou de fournisseur %s', (value) => {
    const source = `const value = ${JSON.stringify(value)};`;
    expect(findModelLiterals('src/example.ts', source)).toEqual([]);
  });

  it('repère des identifiants dans les chaînes et les exemples', () => {
    const source = `const model = 'gpt-4o'; const help = "Example: qwen3:4b";`;
    expect(findModelLiterals('src/example.ts', source).map(item => item.value)).toEqual(['gpt-4o', 'qwen3:4b']);
  });

  it('distinguishes declared GLSL phase symbols from standalone model IDs', () => {
    const source = 'const shader = `float phi12 = 0.0; float phi21 = PI - phi12; vec3 phi23 = vec3(0.0);`; const models = ["phi12", "phi4", "gpt-4o"];';
    expect(findModelLiterals('src/viewer.bundle.js', source).map(item => item.value))
      .toEqual(['phi12', 'phi4', 'gpt-4o']);
  });

  it('détecte les familles supplémentaires', () => {
    const source = `const models = ['kimi-k3', 'minimax-m3', 'glm-5.1', 'nemotron-3-super', 'qwen-max', 'qwen-plus', 'qwen-turbo'];`;
    expect(findModelLiterals('src/example.ts', source)).toHaveLength(7);
  });

  it('ne prend pas les commentaires ni les noms de fournisseur seuls pour des identifiants', () => {
    const source = `// gpt-4o\nconst provider = 'openai';`;
    expect(findModelLiterals('src/example.ts', source)).toEqual([]);
  });

  it('détecte les identifiants dans les fragments statiques des templates', () => {
    const source = 'const text = `Modèle gemini-2.5-flash : ${value}`;';
    expect(findModelLiterals('src/example.ts', source).map(item => item.value)).toEqual(['gemini-2.5-flash']);
  });

  it('détecte les identifiants dans le JSX des composants', () => {
    const source = 'export const Item = () => <Option value="grok-3" label={"Modèle"} />;';
    expect(findModelLiterals('src/ui/item.tsx', source).map(item => item.value)).toEqual(['grok-3']);
  });
});

describe('cliquet de la garde', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) removeTestDir(directory);
  });

  it('parcourt les sources TypeScript, TSX et JavaScript hors des données de modèles', () => {
    const root = makeTmpDir('garde-modeles-');
    directories.push(root);
    for (const file of ['src/a.ts', 'src/ui/b.tsx', 'src/shim.js', 'src/config/data/c.ts', 'src/notes.md']) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), 'export {};\n');
    }
    expect(listSourceFiles(root)).toEqual(['src/a.ts', 'src/config/data/c.ts', 'src/shim.js', 'src/ui/b.tsx']);
  });

  it('compte les identifiants par fichier', () => {
    expect(countByFile([
      { file: 'src/a.ts', line: 1, value: 'gpt-4o' },
      { file: 'src/a.ts', line: 2, value: 'gpt-4o-mini' },
      { file: 'src/b.ts', line: 3, value: 'grok-3' },
    ])).toEqual({ 'src/a.ts': 2, 'src/b.ts': 1 });
  });

  it('passe quand chaque fichier reste à son plafond', () => {
    const result = compareWithBaseline({ 'src/a.ts': 2 }, { total: 2, files: { 'src/a.ts': 2 } });
    expect(result).toEqual({ total: 2, ceiling: 2, exceeded: [], stale: [] });
  });

  it('échoue quand un fichier dépasse son plafond ou quand un nouveau fichier apparaît', () => {
    const result = compareWithBaseline(
      { 'src/a.ts': 3, 'src/new.ts': 1 },
      { total: 2, files: { 'src/a.ts': 2 } },
    );
    expect(result.exceeded).toEqual([
      { file: 'src/a.ts', count: 3, ceiling: 2 },
      { file: 'src/new.ts', count: 1, ceiling: 0 },
    ]);
    expect(result.total).toBe(4);
    expect(result.ceiling).toBe(2);
  });

  it('signale un plafond à baisser quand un fichier a été nettoyé ou supprimé', () => {
    const result = compareWithBaseline(
      { 'src/a.ts': 1 },
      { total: 5, files: { 'src/a.ts': 2, 'src/gone.ts': 3 } },
    );
    expect(result.exceeded).toEqual([]);
    expect(result.stale).toEqual([
      { file: 'src/a.ts', count: 1, ceiling: 2 },
      { file: 'src/gone.ts', count: 0, ceiling: 3 },
    ]);
  });

  it('ne fait que baisser le plafond, jamais le monter', () => {
    const baseline = { total: 5, files: { 'src/a.ts': 2, 'src/gone.ts': 3 } };
    expect(tightenBaseline({ 'src/a.ts': 1 }, baseline)).toEqual({ total: 1, files: { 'src/a.ts': 1 } });
    expect(() => tightenBaseline({ 'src/a.ts': 3 }, baseline)).toThrow(/src\/a\.ts/);
    expect(() => tightenBaseline({ 'src/new.ts': 1 }, baseline)).toThrow(/src\/new\.ts/);
  });

  it('refuse un plafond incohérent ou mal formé', () => {
    expect(parseBaseline('{"total":3,"files":{"src/a.ts":3}}')).toEqual({ total: 3, files: { 'src/a.ts': 3 } });
    expect(() => parseBaseline('{"total":4,"files":{"src/a.ts":3}}')).toThrow(/total/);
    expect(() => parseBaseline('{"total":0,"files":{"src/a.ts":0}}')).toThrow(/src\/a\.ts/);
    expect(() => parseBaseline('{"total":1,"files":{"src\\\\a.ts":1}}')).toThrow(/src\\a\.ts/);
    expect(() => parseBaseline('[]')).toThrow();
  });
});

describe('replis vers un fournisseur fixe', () => {
  const values = (source: string) => findFixedProviderFallbacks('src/a.ts', source).map(item => item.value);

  it.each([
    ["const m = process.env.GROK_MODEL || 'grok-3-latest';", 'GROK_MODEL || …'],
    ["const m = config.model || process.env.GROK_MODEL?.trim() || DEFAUT;", 'GROK_MODEL || …'],
    ["const m = env['GROK_MODEL'] ?? fallbackData.offlineGrokDefault;", 'GROK_MODEL || …'],
    ['const m = profile.model || MODEL_DEFAULTS.xai;', 'MODEL_DEFAULTS.xai'],
    ["const p = settings.provider || 'grok';", "|| 'grok'"],
    ['const k = resolveActiveProviderApiKey();', 'resolveActiveProviderApiKey()'],
    ['const c = new CodeBuddyClient(apiKey);', 'new CodeBuddyClient without an address'],
    ['const c = new CodeBuddyClient(apiKey, model);', 'new CodeBuddyClient without an address'],
    ['const m = chosen || fallbackData.roleModels.videoAnalysis;', 'fallbackData.roleModels.videoAnalysis'],
    ['const m = chosen || (MODEL_DEFAULTS.openai);', 'MODEL_DEFAULTS.openai'],
    ["const m = chosen ?? fallbackData.peerChatDefaults['chatgpt-oauth'];", "fallbackData.peerChatDefaults['chatgpt-oauth']"],
  ])('refuse %s', (source, expected) => expect(values(source)).toEqual([expected]));

  it.each([
    'const c = new CodeBuddyClient(endpoint.apiKey, endpoint.model, endpoint.baseURL);',
    "const label = process.env.GROK_MODEL || 'unknown';",
    "const color = theme || 'grok';",
    'const { apiKey, baseURL, model } = requireAuxiliaryEndpoint("hooks");',
  ])('accepte %s', source => expect(values(source)).toEqual([]));
});

describe('contextes, sorties et prix écrits en nombres', () => {
  const values = (source: string) => findCapabilityNumbers('src/a.ts', source).map(item => item.value);

  it.each([
    ['const cfg = { contextWindow: 200_000 };', ['contextWindow: 200000']],
    ['const cfg = { contextWindow: found?.contextWindow ?? 32768, maxOutputTokens: 4096 };', ['contextWindow: 32768', 'maxOutputTokens: 4096']],
    ['const DEFAULT_CONTEXT_WINDOW = 8192;', ['DEFAULT_CONTEXT_WINDOW: 8192']],
    ['const size = model.contextWindow || 131072;', ['contextWindow: 131072']],
    ['const price = { inputPer1M: 3, outputPer1M: 15 };', ['inputPer1M: 3', 'outputPer1M: 15']],
    ['const window = { contextWindow: long ? 1_050_000 : 200_000 };', ['contextWindow: 1050000']],
  ])('refuse %s', (source, expected) => expect(values(source)).toEqual(expected));

  it.each([
    'const cfg = { contextWindow: model.contextWindow, maxOutputTokens: data.maxOutputTokens };',
    'await client.chat(messages, [], { maxTokens: 80 });',
    'const total = { inputCost: 0, outputCost: 0 };',
  ])('accepte %s', source => expect(values(source)).toEqual([]));
});

describe('garde complète', () => {
  it('mesure les deux arbres, sans les essais de Cowork, et refuse un cas fabriqué', () => {
    const root = makeTmpDir('garde-complete-');
    try {
      const write = (file: string, text: string) => {
        mkdirSync(join(root, file, '..'), { recursive: true });
        writeFileSync(join(root, file), text);
      };
      write('src/a.ts', "export const m = process.env.GROK_MODEL || 'grok-3';\n");
      write('cowork/src/b.tsx', "export const c = { id: 'gpt-4o', contextWindow: 128000 };\n");
      write('cowork/src/b.test.tsx', "export const c = { id: 'gpt-4o', contextWindow: 128000 };\n");
      const found = measure(root);
      expect(Object.fromEntries(Object.entries(found).map(([name, items]) => [name, countByFile(items)]))).toEqual({
        src: { 'src/a.ts': 1 },
        cowork: { 'cowork/src/b.tsx': 1 },
        fallbacks: { 'src/a.ts': 1 },
        numbers: { 'cowork/src/b.tsx': 1 },
      });
      const empty = { total: 0, files: {} };
      for (const items of Object.values(found)) expect(compareWithBaseline(countByFile(items), empty).exceeded).toHaveLength(1);
    } finally {
      removeTestDir(root);
    }
  });

  it('refuse un plafond absent ou un chemin hors des deux arbres', () => {
    const empty = { total: 0, files: {} };
    expect(parseBaselines(JSON.stringify({ ...empty, cowork: empty, fallbacks: empty, numbers: empty })).cowork).toEqual(empty);
    expect(() => parseBaselines(JSON.stringify({ ...empty, cowork: empty, fallbacks: empty }))).toThrow(/invalide/);
    expect(() => parseBaselines(JSON.stringify({ ...empty, cowork: { total: 1, files: { 'src/a.ts': 1 } }, fallbacks: empty, numbers: empty }))).toThrow(/src\/a\.ts/);
  });
});
