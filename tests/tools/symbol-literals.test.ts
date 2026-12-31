import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ASTParser } from '../../src/tools/intelligence/ast-parser.js';
import { SymbolSearch } from '../../src/tools/intelligence/symbol-search.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

// Each snippet has distinct invented words, including in fake declarations.
// Inspect the whole object, including import/export metadata and the cached result.
const samples = {
  ts: [
    'function Routes(x: `plumPath${string}plumEnd`): `plumTag${number}` {}',
    'function K(x: "plumA" | "plumB" = "plumC") {}',
    'const strip = s.replace(/"/g, "");\nconst secret_key = "plumA";\nexport function Copy(x = "plumA") {}',
    'const msg = `status: ${ok ? `it\'s ok` : "plumB"}`;\nconst secret_key = "plumC";\nfunction Copy(x = "plumC") {}',
    'const secret_key: Record<string, { id: string; key: string }> = {a:{id:"plumD",key:"plumE"}};\nfunction Copy(x = "plumE") {}',
    'const secret_key = count < limit\nconst id = (x: string) => x\nexport function Copy(label = "plumF") {}',
    'import { "plumG" as local } from "plumH"; export { local as "plumI" } from "plumJ";',
    'function Typed(x: "plumK" | "plumL" = "plumM"): "plumN" | null {}',
    'class Example extends Base<"plumO"> implements X<"plumP"> {}',
    '@Note("class plumQ {}") class Item {}',
    '/** function plumR() {} */ function Note(x: string /* plumS */ = "plumT") {}',
    'interface X extends Base<"plumU"> {}',
    'function Numbered(x: 97654321098765 = 97654321098765, y = 0xabcdef012345n) {}',
    'function Broken(x = "plumV, fake: plumW) {}',
  ],
  js: [
    'function Mix(re = /["\x27,]plumAA/g, other = "plumAB") {}',
    'function Copy(x = `plumAC ${`plumAD ${v}`} plumAE`) {}',
    'import thing from "plumAF";',
    'const text = `plumAG\nfunction plumAH() {}\n`;',
    'const text = "export function plumAI() {}";',
    'function Defaults(x = { item: "plumAJ" }, y = ["plumAK"]) {}',
    'function Escaped(x = "plumAL\\"), plumAM", z = "plumAN") {}',
    'function Values(a = 34.789123456789, b = 4.321e+98) {}',
  ],
  py: [
    'value = f"{format("def plumNested(): pass")}"',
    'value = "def plumBroken(): pass' + String.fromCharCode(92),
    'class Client:\n    def __init__(self): self.secret_key = "plumBA"\ndef Copy(x="plumBA"): pass',
    'def Copy(x: Literal["plumBB", "plumBC"]="plumBD") -> Literal["plumBE"]: pass',
    '@note("def plumBF(): pass")\ndef Test(): pass',
    '"""plumBG\ndef plumBH(): pass\n"""',
    'def Example(x=r"plumBI", y=b"plumBJ", z=f"plumBK{2}"): pass',
    'def Number(x=123_456_789_123): pass',
    'from module import Foo  # def plumBL(): pass',
    'class Example(Base["plumBM"]): pass',
  ],
  go: [
    'import "plumCA"\nvar secretKey []string = []string{"plumCA"}',
    'import "plumCB"\nconst secretKey pkg.Secret = "plumCB"',
    'var text = `plumCC\nfunc plumCD() {}\n`',
    '/* func plumCE() {} */',
    'func Demo(x [9876543210456]byte) string { return "plumCF" }',
    'import ("plumCG")',
    'func Note(x string /* plumCH */) {}',
  ],
  rs: [
    '/* note /* nested */ fn plumComment() {} */',
    'const NOTE: &str = r"plumRaw \\"; const NEXT: &str = "fn plumNext() {}";',
    'const TEXT: &str = "function plumDA() {}";',
    'const TEXT: &str = r###"plumDB " class plumDC {} "###;',
    '/* function plumDD() {} */',
    'const BYTES: [u8; 8765432109876] = [0; 8765432109876];',
    '#[doc = "class plumDE {}"] pub fn read() {}',
    'const VALUE: &str = "plumDF\nfunction plumDG() {}";',
  ],
};

for (const [ext, snippets] of Object.entries(samples)) {
  it.each(snippets)('omits all literal payloads in ' + ext + ': %s', async snippet => {
    const dir = makeTmpDir('symbol-text-');
    try {
      const file = join(dir, 'example.' + ext);
      const witness = ext === 'go' ? 'func Witness(x string) {}' : ext === 'py' ? 'def Witness(x: str): pass'
        : ext === 'rs' ? 'pub fn Witness(x: i32) {}' : 'function Witness(x) {}';
      const source = witness + '\n' + snippet;
      await writeFile(file, source);
      const parser = new ASTParser();
      const parsed = await parser.parseFile(file);
      expect(await parser.parseFile(file)).toBe(parsed);
      const search = new SymbolSearch(parser);
      await search.buildIndex(dir);
      const hits = await search.search({ query: 'Witness', fuzzy: false });
      const output = JSON.stringify([parsed, hits]);
      for (const word of source.match(/plum[A-Za-z]+|[\d_]{10,}|0x\w+|4\.321e\+98/g) ?? []) {
        expect.soft(output).not.toContain(word);
      }
      expect(hits[0]?.symbol.name).toBe('Witness');
      if (snippet.includes('def Copy')) {
        expect(parsed.symbols.find(s => s.name === 'Copy')).toMatchObject({ signature: 'def Copy(…)', parameters: [] });
      } else if (snippet.includes('function Copy')) {
        expect(parsed.symbols.find(s => s.name === 'Copy')?.parameters?.[0]?.defaultValue).toBe('…');
      }
    } finally { await removeTmpDirAsync(dir); }
  });
}

it('keeps names, types, defaults and original offsets after masking', () => {
  const source = 'const a = "watermelon"; function Mix(x: Map<K, V> = make("apple"), y?: boolean): string {}';
  const parsed = new ASTParser().parseContent(source, 'sample.ts');
  const fn = parsed.symbols.find(s => s.name === 'Mix')!;
  expect(fn.signature).toContain('Mix(x: Map<K, V> = …, y?: boolean)');
  expect(fn.returnType).toBe('string');
  expect(fn.range.start.offset).toBe(source.indexOf('function'));
  expect(fn.parameters).toMatchObject([{ name: 'x', type: 'Map<K, V>', defaultValue: '…' }, { name: 'y', type: 'boolean' }]);
  expect(JSON.stringify(parsed)).not.toMatch(/watermelon|apple|make/);
});

it('does not classify hidden import paths as a package named after the placeholder', async () => {
  const { DependencyAnalyzer } = await import('../../src/tools/intelligence/dependency-analyzer.js');
  const { CodeContextBuilder } = await import('../../src/tools/intelligence/code-context.js');
  const dir = makeTmpDir('symbol-deps-');
  try {
    const file = join(dir, 'sample.ts');
    await writeFile(file, 'import { item } from "plumModule";');
    const parser = new ASTParser();
    expect((await parser.parseFile(file)).imports[0]).toMatchObject({ source: '…', specifiers: [{ name: 'item' }] });
    expect((await new CodeContextBuilder(parser).buildFileContext(file)).dependencies).toEqual([]);
    expect((await new DependencyAnalyzer({}, parser).analyze(dir)).externalDependencies.size).toBe(0);
  } finally { await removeTmpDirAsync(dir); }
});

it('keeps reference positions without reintroducing literals from a caller', async () => {
  const dir = makeTmpDir('symbol-uses-');
  try {
    await writeFile(join(dir, 'definition.ts'), 'export function Draw(x = "plumOrigin") {}');
    await writeFile(join(dir, 'caller.ts'), 'Draw("plumCall"); // plumComment');
    const search = new SymbolSearch(new ASTParser());
    await search.buildIndex(dir);
    const results = await search.search({ query: 'Draw', fuzzy: false, includeUsages: true });
    expect(results[0]?.usages).toContainEqual(expect.objectContaining({ type: 'call' }));
    expect(JSON.stringify(results)).not.toContain('plum');
  } finally { await removeTmpDirAsync(dir); }
});

it('preserves local edges using resolved project files without caching the quoted import', async () => {
  const { DependencyAnalyzer } = await import('../../src/tools/intelligence/dependency-analyzer.js');
  const dir = makeTmpDir('symbol-links-');
  try {
    const file = join(dir, 'index.ts');
    const target = join(dir, 'local.ts');
    await writeFile(file, 'import { item } from "./local"; import pkg from "plumExternal";');
    await writeFile(target, 'export const item = "plumLocal";');
    const graph = (await new DependencyAnalyzer().analyze(dir)).graph;
    expect(graph.nodes.get(file)?.dependencies).toEqual([target]);
    expect(graph.nodes.get(target)?.dependents).toEqual([file]);
    expect(JSON.stringify([...graph.nodes.values(), ...graph.edges])).not.toMatch(/plumExternal|plumLocal|"\.\/local"/);
  } finally { await removeTmpDirAsync(dir); }
});

it('does not insert a hidden literal type into a generated interface', async () => {
  const { RefactoringAssistant } = await import('../../src/tools/intelligence/refactoring-assistant.js');
  const dir = makeTmpDir('symbol-interface-');
  try {
    const file = join(dir, 'example.ts');
    await writeFile(file, 'class Demo {\n  mode(label: "plumMode") {}\n}\nfunction mode(label: "plumMode") {}\n');
    const parser = new ASTParser();
    const [owner, member] = (await parser.parseFile(file)).symbols;
    expect(member?.parameters?.[0]?.type).toBe('…');
    expect(member).toMatchObject({ type: 'method', parentId: owner!.id, visibility: 'public' });
    const result = await new RefactoringAssistant(parser).refactor({ type: 'extractInterface', filePath: file, newName: 'Example' });
    expect(result).toMatchObject({ success: false, changes: [], error: expect.stringMatching(/literal type/i) });
  } finally { await removeTmpDirAsync(dir); }
});

it.each(['ts', 'js', 'go', 'rs', 'py'])('excludes every quoted value in an independent %s corpus', ext => {
  const values = Array.from({ length: 32 }, (_, i) => '"apricot_' + i + '_jam"');
  const source = values.map((value, i) => {
    if (ext === 'py') return 'def Read' + i + '(x: Literal[' + value + '] = ' + value + '): pass';
    if (ext === 'go') return 'import ' + value + '\nfunc Read' + i + '() string { return ' + value + ' }';
    if (ext === 'rs') return '#[doc = ' + value + '] pub fn Read' + i + '() -> String { ' + value + '.into() }';
    return 'import mod' + i + ' from ' + value + '; function Read' + i + '(x = ' + value + ') {}';
  }).join('\n');
  const result = new ASTParser().parseContent(source, 'sample.' + ext);
  expect(result.symbols.filter(s => s.name.startsWith('Read'))).toHaveLength(values.length);
  const output = JSON.stringify(result);
  for (const [, literal] of source.matchAll(/"([^"]+)"/g)) expect(output).not.toContain(literal);
});
