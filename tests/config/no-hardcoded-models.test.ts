import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareWithBaseline,
  countByFile,
  findModelLiterals,
  listSourceFiles,
  parseBaseline,
  tightenBaseline,
} from '../../scripts/check-no-hardcoded-models.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('garde des identifiants de modèles', () => {
  it('excludes provider identifiers and command operation names but retains model families', () => {
    const source = `const ids = ['kimi-coding', 'kimi-coding-cn', 'kimi-cn', 'minimax-cn', 'command-safe', 'command-network', 'command-system', 'command-destructive', 'command-routing.js', 'kimi-k3', 'minimax-m3', 'command-r', 'command-r-plus-v1:0', 'command-a-reasoning-08-2025'];`;
    expect(findModelLiterals('src/example.ts', source).map(item => item.value)).toEqual(['kimi-k3', 'minimax-m3', 'command-r', 'command-r-plus-v1:0', 'command-a-reasoning-08-2025']);
  });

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
