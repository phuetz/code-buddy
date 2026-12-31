import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CsvPreviewTool } from '../../src/tools/csv-preview-tool.js';
import { CsvAnalyzeTool } from '../../src/tools/csv-analyze-tool.js';
import { DepInspectTool } from '../../src/tools/dep-inspect-tool.js';
import { TodoScanTool } from '../../src/tools/todo-scan-tool.js';
import { cleanPreviewValue, maskKeyLines, ToolPreview } from '../../src/tools/tool-preview.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

let root: string;
beforeEach(() => { root = makeTmpDir('preview-corpus-'); });
afterEach(() => removeTmpDirAsync(root));

const privateUrls = [
  ...[...'<>"\'/?#@:`'].map(char => 'demo://admin:fixture' + char + 'marker@host/page'),
  ...['/', '?', '#'].map(char => 'demo://first.last:123' + char + 'fixture-marker@host/page'),
  'https://fixture/marker?part=@host/page',
  'demo://admin:fixture://marker@host/page',
];

it.each(privateUrls)('masks the complete user info in %s', url => {
  expect(cleanPreviewValue(url)).toBe(url.split('://')[0] + '://[REDACTED]@host/page');
});

it('keeps separate quoted public literals intact', () => {
  const code = "const a='https://api.example.test/v1',b='mailto:ops@example.test';";
  expect(cleanPreviewValue(code)).toBe(code);
});

const privateKeys = [
  ...['xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'xoxs-', 'xoxe-', 'ghp_', 'npm_', 'sk-']
    .map(prefix => prefix + 'fixture-marker'),
  'xoxa-marker', 'xoxe-marker', 'fixture-marker', 'fixture-words-with-marker', 'fixture_marker', 'marker',
  'fixture.marker',
];

it.each(privateKeys)('protects key fields and CSV cells for %s', async key => {
  expect.soft(cleanPreviewValue(JSON.stringify({ key }))).not.toContain('marker');
  expect.soft(cleanPreviewValue('const key = "' + key + '";')).not.toContain('marker');
  const file = join(root, 'rows.csv');
  await writeFile(file, 'key,primary-key\n' + key + ',' + key);
  const result = await new CsvPreviewTool().execute({ file });
  expect(result.success).toBe(true);
  expect(JSON.stringify(result.data)).not.toContain('marker');
  expect(result.data).toMatchObject({ preview: [{ key: expect.stringContaining('[REDACTED') }] });
  expect(result.output).not.toContain('marker');
});

it('treats a column without a value as sensitive', () => {
  expect(ToolPreview.sensitiveColumn('key')).toBe(true);
  expect(ToolPreview.sensitiveColumn('key', 'fixture.marker')).toBe(true);
});

it('keeps dotted translation labels only alongside localization fields', async () => {
  const file = join(root, 'rows.csv');
  await writeFile(file, 'key,en,fr\nmenu.title,Menu,Menu');
  const result = await new CsvPreviewTool().execute({ file });
  expect(result.output).toContain('menu.title');
  expect(cleanPreviewValue('{"key":"menu.title","en":"Menu"}')).toContain('menu.title');
  for (const field of ['extra', 'id', 'zz']) {
    expect.soft(cleanPreviewValue(JSON.stringify({ key: 'fixture.marker', [field]: 'data' }))).not.toContain('marker');
    expect.soft(ToolPreview.sensitiveColumn('key', 'fixture.marker', ['key', field])).toBe(true);
  }
  expect.soft(cleanPreviewValue('{"key":"marker","label":"Display"}')).not.toContain('marker');
});

it('protects the analysis preview and statistics for private CSV columns', async () => {
  const file = join(root, 'rows.csv');
  await writeFile(file, 'key,password,note\nfixture-marker,1234567,public');
  const result = await new CsvAnalyzeTool().execute({ path: file });
  expect(result.output).toContain('public');
  expect(result.output).not.toMatch(/marker|1234567/);
});

it('keeps field context for ambiguous dependency and script values', async () => {
  await writeFile(join(root, 'package.json'), JSON.stringify({
    dependencies: { token: 'fixture-marker' }, scripts: { password: 'fixture-marker' },
  }));
  const result = await new DepInspectTool().execute({ root });
  expect(result.success).toBe(true);
  expect(JSON.stringify(result)).not.toContain('marker');
});

it('ignores markers inside private values and keeps independent annotations', async () => {
  await writeFile(join(root, 'notes.txt'), [
    'password: fixture-xxx-marker',
    'https://admin:fixture/xxx/marker@host/page',
    '// TODO keep FIXME password: fixture-HACK-marker',
  ].join('\n'));
  const result = await new TodoScanTool().execute({ root });
  expect(result.success).toBe(true);
  expect.soft(result.output).not.toMatch(/xxx[-/]marker|HACK-marker/);
  expect.soft(JSON.stringify(result.data)).not.toContain('marker');
  expect(result.data).toMatchObject({ total: 2, byType: {
    TODO: [{ text: 'keep' }], FIXME: [{ text: 'password: [REDACTED]' }], HACK: [], XXX: [],
  } });
});

it('keeps npm ranges and commands independent of their names and filters the values', async () => {
  const dependencies = {
    jsonwebtoken: '^9.0.2', cookie: '^0.6.0', 'js-cookie': '^3.0.5',
    'next-auth': '^4.24.7', 'passport-jwt': '^4.0.1', tiktoken: '^1.0.15',
  };
  await writeFile(join(root, 'package.json'), JSON.stringify({
    dependencies, scripts: { 'test:auth': 'vitest run', check: 'echo token=fixture-marker' },
    devDependencies: { 'fixture-token': 'git+https://fixture:marker@host/repo' },
  }));
  const result = await new DepInspectTool().execute({ root });
  expect(result.success).toBe(true);
  expect.soft(result.data).toMatchObject({ dependencies, scripts: { 'test:auth': 'vitest run' } });
  for (const value of [...Object.values(dependencies), 'vitest run']) expect.soft(result.output).toContain(value);
  expect(JSON.stringify(result)).not.toContain('marker');
});

it('filters each CSV analysis surface including ordinary cells and both header renderings', async () => {
  const file = join(root, 'password=filename-marker.csv');
  await writeFile(file, ['token=header-marker,note,public', '42,password=cell-marker,oak',
    '43,-----BEGIN ' + 'PRIVATE KEY-----,fixture-marker', '44,second-marker,-----END ' + 'PRIVATE KEY-----',
  ].join('\n'));
  const result = await new CsvAnalyzeTool().execute({ path: file });
  expect(result.success, result.error).toBe(true);
  expect(result.output).toContain('oak');
  expect(result.output).toContain('[REDACTED:private\\_key]');
  expect(result.output?.match(/token=\[REDACTED\]/g)).toHaveLength(2);
  expect(result.output).toContain('password=[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('marker');
});

it('keeps distinct public auth scripts while protecting credential labels', async () => {
  const scripts = { 'next-auth:check': 'vitest run check', 'auth:unit': 'vitest run unit', 'auth:e2e': 'vitest run e2e', 'auth:db:seed': 'node seed' };
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { ...scripts, 'token:fixture-marker': 'echo test' } }));
  const result = await new DepInspectTool().execute({ root });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ scripts });
  for (const name of Object.keys(scripts)) expect(result.output).toContain(name);
  expect(JSON.stringify(result)).not.toContain('marker');
  for (const prefix of ['cookie', 'access_key', 'token', 'secret']) {
    expect.soft(ToolPreview.packageLabel(prefix + ':fixture-marker', true)).not.toContain('marker');
  }
});

it('keeps recognized package specifications and commands in both channels', async () => {
  const dependencies = {
    jsonwebtoken: 'workspace:*', cookie: 'latest', 'next-auth': 'next', tiktoken: 'file:../packages/auth',
    '@org/auth': 'npm:cookie-es@^1.0.0', 'js-cookie': 'github:org/repo', '@org/tokens': 'link:../tokens',
  };
  const scripts = { auth: 'vitest run src/auth', tokens: 'style-dictionary build', 'auth:build': 'npm run build' };
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies, scripts }));
  const result = await new DepInspectTool().execute({ root });
  expect(result.data).toMatchObject({ dependencies, scripts });
  for (const [name, value] of Object.entries({ ...dependencies, ...scripts })) {
    expect(result.output).toContain(`${name} | ${value}`);
  }
});

it('does not trust colons, numeric ranges or version-shaped credentials', async () => {
  const fields = { password: '1234567', secret: '1.2.3', token: 'fixture-marker' };
  await writeFile(join(root, 'package.json'), JSON.stringify({
    dependencies: fields, engines: fields, devDependencies: fields,
    scripts: { 'auth:password': 'fixture-marker', 'deploy:token': 'fixture-marker', 'prod:secret': 'fixture-marker' },
  }));
  const result = await new DepInspectTool().execute({ root });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ scripts: { 'auth:password': '[REDACTED]' } });
  expect(result.output).toContain('[REDACTED]');
  expect(JSON.stringify(result)).not.toMatch(/marker|1234567|1\.2\.3/);
});

it('masks private blocks spanning CSV rows before computing numeric statistics', async () => {
  const file = join(root, 'blocks.csv');
  const lines = ['note,amount', '-----BEGIN ' + 'PRIVATE KEY-----,1', 'fixture-marker,1234567',
    '-----END ' + 'PRIVATE KEY-----,2', 'public,3'];
  await writeFile(file, lines.join('\n'));
  for (const result of [await new CsvPreviewTool().execute({ file }), await new CsvAnalyzeTool().execute({ path: file })]) {
    expect(result.output).toContain('public');
    expect(JSON.stringify(result)).not.toMatch(/marker|1234567/);
  }
});

it('protects the prefix of a log tail even when its closing fence is colored', () => {
  const lines = ['fixture-marker', '-----E\x1b[31mND\x1b[0m PRIVATE KEY-----', 'public'];
  expect(maskKeyLines(lines)).toEqual(['[REDACTED:private_key]', '[REDACTED:private_key]', 'public']);
});

it('protects a CSV tail before the first full row', async () => {
  const file = join(root, 'tail.csv');
  await writeFile(file, ['note,password', 'fixture-marker,1234567', '-----END ' + 'PRIVATE KEY-----,2', 'public,protected-marker'].join('\n'));
  for (const result of [await new CsvPreviewTool().execute({ file }), await new CsvAnalyzeTool().execute({ path: file })]) {
    expect(result.output).toContain('public');
    expect(JSON.stringify(result)).not.toMatch(/marker|1234567/);
  }
});

it('bounds preview work on long declarations and repeated fields', () => {
  const started = performance.now();
  for (const prefix of ['type ' + 'a'.repeat(32000), 'type A '.repeat(4500)]) {
    expect(cleanPreviewValue(prefix + '{} token=Token;')).toBe(prefix + '{} token=[REDACTED]');
  }
  expect(performance.now() - started).toBeLessThan(500);
});

it('keeps only public signatures in the symbol parser cache', async () => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const parser = new ASTParser();
  const file = join(root, 'example.ts');
  await writeFile(file, [
    'function fixturemarker() {}', '-----END ' + 'PRIVATE KEY-----', 'function visible(password = "fixture-marker") {}',
  ].join('\n'));
  const result = await parser.parseFile(file);
  expect(await parser.parseFile(file)).toBe(result);
  expect(result.symbols.map(symbol => symbol.name)).toContain('visible');
  expect(result.symbols.find(symbol => symbol.name === 'visible')?.signature).toBe('function visible(password = [REDACTED]');
  expect(JSON.stringify(result)).not.toContain('marker');
});

it.each(['ts', 'js', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'unknown'])(
  'checks the entire parsed object and cache for %s', async ext => {
    const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
    const parser = new ASTParser();
    const file = join(root, 'sample.' + ext);
    const url = 'demo://fixture:fixture-marker@host/page';
    const source = ext === 'go' ? ['import "' + url + '"', 'func Visible(n int) string {}']
      : ext === 'py' ? ['def Visible(password="fixture-marker", n=42): pass']
      : ext === 'rs' ? ['#[doc = "' + url + '"] pub fn Visible(n: i32) -> i32 { n }']
      : [
        'import sdk from "' + url + '"',
        'export { sdk } from "' + url + '"',
        'export const password: "fixture-marker" = "public";',
        'export const value: "' + url + '" = "public";',
        'export function Visible(password = "fixture-marker", n = 42, url = "' + url + '"): "' + url + '" {}',
        'function typed(token: "fixture-marker" = "fixture-marker") {}',
      ];
    await writeFile(file, source.join('\n'));
    const parsed = await parser.parseFile(file);
    const cached = await parser.parseFile(file);
    expect(cached).toBe(parsed);
    const fn = parsed.symbols.find(symbol => symbol.name === 'Visible');
    expect(fn).toBeDefined();
    if (ext === 'py') expect(fn).toMatchObject({ signature: 'def Visible(…)', parameters: [] });
    else if (ext === 'rs') expect(fn?.returnType).toBeUndefined();
    else if (ext !== 'go') expect(fn?.parameters?.[1]?.defaultValue).toBe('…');
    if (!['py', 'rs'].includes(ext)) expect(parsed.imports[0]?.source).toBe('…');
    if (!['py', 'go', 'rs'].includes(ext)) {
      expect(parsed.exports[0]?.source).toBe('…');
      expect(fn?.returnType).toBe('…');
      expect(parsed.symbols.find(symbol => symbol.name === 'value')?.metadata.valueType).toBe('…');
    }
    expect(JSON.stringify(cached)).not.toContain('marker');
  },
);

it('only protects a prefix before the first opening fence, including partial files', () => {
  const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const end = '-----END ' + 'PRIVATE KEY-----';
  const hidden = '[REDACTED:private_key]';
  expect(maskKeyLines(['fixture-marker', end, 'visible', begin, end, 'public', '// ' + end]))
    .toEqual([hidden, hidden, 'visible', hidden, hidden, 'public', hidden]);
  expect(maskKeyLines(['visible', '// "' + begin + '"', 'fixture-marker', 'more']))
    .toEqual(['visible', hidden, hidden, hidden]);
});

it('preserves public auth script prefixes and masks private assignments', () => {
  for (const name of ['next-auth:check', 'web.AUTH:test', 'auth:unit']) {
    expect.soft(ToolPreview.packageLabel(name, true)).toBe(name);
  }
  for (const name of ['_auth:fixture-marker', 'token-auth:fixture-marker', 'password:fixture-marker']) {
    expect.soft(ToolPreview.packageLabel(name, true)).not.toContain('marker');
  }
});

const symbolCases = ['ts', 'js', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'unknown'].flatMap(ext =>
  ['password', 'label', 'secret_key', 'display_name', 'passwordHash', 'displayName'].map(name => ({ ext, name })),
);

// Go has no default parameters or literal unions. Its import repeats the constant.
it.each(symbolCases)('filters literals throughout the cache for $ext / $name', async ({ ext, name }) => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const parser = new ASTParser();
  const file = join(root, 'sample.' + ext);
  const py = ext === 'py';
  const constant = py ? name.toUpperCase() : name;
  const union = py ? 'None | Literal["fixture-type"]' : 'null | "fixture-type"';
  const constantType = union.replace('fixture-type', 'fixture-constant');
  const source = ext === 'go' ? [
    'import "fixture-initial"',
    'const ' + name + ' string = "fixture-initial"',
    'func Visible(' + name + ' string) string {}',
  ] : ext === 'rs' ? [
    'const ' + name + ': &str = "fixture-initial";',
    'pub fn Visible(' + name + ': &str) -> &str { "fixture-default" }',
    'fn Typed(x: Foo<{len("fixture-type")}>) {}',
  ] : py ? [
    'def Visible(' + name + ' = "fixture-default", label2 = "fixture-neighbor"): pass',
    'def Typed(' + name + ': ' + union + ' = None): pass',
    constant + ': ' + constantType + ' = "fixture-initial"',
    'def copy(value = "fixture-initial", other = "fixture-type"): pass',
  ] : [
    'import sdk from "fixture-initial"',
    'export function Visible(' + name + ' = "fixture-default", label2 = "fixture-neighbor") {}',
    'function Typed(' + name + ': ' + union + ' = null) {}',
    'export const ' + name + ': ' + constantType + ' = "fixture-initial";',
    'function copy(value = "fixture-default"): "fixture-type" {}',
  ];
  await writeFile(file, source.join('\n'));
  const parsed = await parser.parseFile(file);
  expect(await parser.parseFile(file)).toBe(parsed);
  const symbol = (id: string) => parsed.symbols.find(item => item.name === id);
  const fn = symbol('Visible');
  if (py) {
    expect(fn).toMatchObject({ signature: 'def Visible(…)', parameters: [] });
    expect(symbol('Typed')).toMatchObject({ signature: 'def Typed(…)', parameters: [] });
  } else if (ext === 'rs') {
    expect(fn).toMatchObject({ signature: 'fn Visible(…)', parameters: [] });
    expect(fn?.returnType).toBeUndefined();
  } else expect(fn?.parameters?.[0]?.name).toBe(name);
  expect(symbol(constant)?.type).toBe('constant');
  if (ext === 'go') {
    expect(fn?.parameters?.[0]?.type).toBe('string');
    expect(fn?.returnType).toBe('string');
  } else {
    if (ext === 'rs') {
      expect(symbol('Typed')?.signature).toBe('fn Typed(…)');
    } else if (!py) {
      expect.soft(fn?.signature).toContain(name === 'password' ? 'password = [REDACTED]' : name + ' = …, label2 = …');
      expect.soft(fn?.parameters?.[0]?.defaultValue).toBe('…');
      expect.soft(symbol('Typed')?.parameters?.[0]?.type).toBe(union.replace('"fixture-type"', '…'));
    }
    if (py) expect(symbol(constant)?.metadata.valueType).toBeUndefined();
    else if (ext !== 'rs') expect.soft(symbol(constant)?.metadata.valueType).toBe(constantType.replace('"fixture-constant"', '…'));
  }
  expect(JSON.stringify(parsed)).not.toMatch(/fixture-(default|type|initial|constant|neighbor)/);
});

it.each(['ts', 'js', 'py'])('keeps names and return type structure in %s', async ext => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const py = ext === 'py';
  const params = 'maxTokens = 4096, hasPassword = ' + (py ? 'False' : 'false');
  const returns = py ? 'Literal["valid", "expired"]' : '"valid" | "expired"';
  const source = py ? 'def verifyToken(' + params + ') -> ' + returns + ': pass'
    : 'export function verifyToken(' + params + '): ' + returns + ' {}';
  const [fn] = new ASTParser().parseContent(source, 'sample.' + ext).symbols;
  if (py) {
    expect(fn).toMatchObject({ signature: 'def verifyToken(…)', parameters: [] });
    expect(fn?.returnType).toBeUndefined();
    return;
  }
  expect.soft(fn?.signature).toContain('maxTokens = …, hasPassword = [REDACTED]');
  expect.soft(fn?.parameters?.map(p => p.defaultValue)).toEqual(['…', '…']);
  expect(fn?.returnType).toBe('… | …');
});

it('treats punctuation inside quoted defaults as literal data', async () => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const result = new ASTParser().parseContent(
    'function sample(secret_key = "fixture-a,b=c:marker", label = "fixture-x,y=z:public") {}', 'sample.ts',
  );
  expect(result.symbols[0]?.parameters?.map(p => p.defaultValue)).toEqual(['…', '…']);
  expect(JSON.stringify(result)).not.toContain('marker');
});

it('preserves typed names and hides every repeated literal', async () => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const source = [
    'function password(password: null | "fixture-type" = "fixture-default", maxTokens: number = 4096, hasPassword: boolean = false) {}',
    'function copy(text = `fixture-type`, display = \'fixture-default\') {}',
    'function more(secret_key = "4096", passwordHash = "false") {}',
  ];
  const parsed = new ASTParser().parseContent(source.join('\n'), 'sample.ts');
  expect.soft(parsed.symbols[0]?.signature).toBe(
    'function password(password: [REDACTED]',
  );
  expect.soft(parsed.symbols[0]?.parameters?.map(p => p.defaultValue)).toEqual(['…', '…', '…']);
  expect(parsed.symbols[2]?.parameters?.map(p => p.defaultValue)).toEqual(['…', '…']);
  expect(JSON.stringify(parsed)).not.toContain('fixture-');
});

it('keeps the protection on non-primitive defaults and partial literals', async () => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const source = [
    'function sample(password = fixtureReference) {}',
    'function partial(secret_key = "fixture-marker)tail") {}',
  ];
  const parsed = new ASTParser().parseContent(source.join('\n'), 'sample.ts');
  expect.soft(parsed.symbols[0]?.parameters?.[0]?.defaultValue).toBe('…');
  expect(JSON.stringify(parsed)).not.toContain('fixture-marker');
});

it.each([
  ['py', '0x' + 'FaCe'.repeat(16)], ['py', '0o' + '12345670'.repeat(5)],
  ['py', '0b' + '1010'.repeat(16)], ['ts', '123_456_789_123_456'],
  ['ts', '123456789e+12'], ['ts', '123456789123456789n'], ['ts', '123456789123456789'],
])('masks sensitive numeric defaults in %s through the symbol index and cache (%s)', async (ext, value) => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const { SymbolSearch } = await import('../../src/tools/intelligence/symbol-search.js');
  const parser = new ASTParser();
  const file = join(root, 'sample.' + ext);
  const params = 'msg, private_key' + (ext === 'py' ? '' : ': number') + ' = ' + value + ', maxTokens = 4096';
  await writeFile(file, ext === 'py' ? 'def FixtureSign(' + params + '): pass' : 'function FixtureSign(' + params + ') {}');
  const parsed = await parser.parseFile(file);
  const search = new SymbolSearch(parser);
  await search.buildIndex(root);
  const results = await search.search({ query: 'FixtureSign', fuzzy: false });
  expect(results[0]?.symbol.signature).toContain('private_key' + (ext === 'py' ? ' = ' : ': ') + '[REDACTED]');
  expect(results[0]?.symbol.parameters?.[2]).toMatchObject({ name: 'maxTokens', defaultValue: '…' });
  expect.soft(JSON.stringify(results)).not.toContain(value);
  expect.soft(results[0]?.symbol.parameters?.[1]?.defaultValue).toBe('…');
  expect(await parser.parseFile(file)).toBe(parsed);
  expect(JSON.stringify(parsed)).not.toContain(value);
});

it('masks a numeric private key in the final find_definition output and on repeat', async () => {
  const { FindDefinitionTool } = await import('../../src/tools/registry/search-tools.js');
  const value = '0x' + 'FaCe'.repeat(16);
  await writeFile(join(root, 'demo.py'), 'def FixtureSign(msg, private_key=' + value + '): pass\n');
  const tool = new FindDefinitionTool();
  for (let i = 0; i < 2; i++) {
    const result = await tool.execute({ symbol_name: 'FixtureSign' }, { cwd: root, sessionId: 'fixture' });
    expect(result.output).toContain('def FixtureSign');
    expect(result.output).not.toContain(value.slice(0, 25));
  }
});

it.each(['parameter', 'constant type', 'initializer'])('masks repeated numeric literals from a sensitive %s', async origin => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const { SymbolSearch } = await import('../../src/tools/intelligence/symbol-search.js');
  const parser = new ASTParser();
  const value = '0x' + 'FaCe'.repeat(8) + 'n';
  const file = join(root, 'numbers.ts');
  const source = origin === 'parameter' ? 'function Sign(private_key: null | ' + value + ' = null) {}'
    : origin === 'constant type' ? 'export const private_key: ' + value + ' | null = null;'
      : 'export const private_key = ' + value + ';';
  await writeFile(file, 'function Copy(x: bigint | ' + value + ' = ' + value + ', count = 4096) {}\n' + source);
  const parsed = await parser.parseFile(file);
  const search = new SymbolSearch(parser);
  await search.buildIndex(root);
  const results = await search.search({ query: 'Copy', fuzzy: false });
  expect(results[0]?.symbol.signature).toContain('count = …');
  expect.soft(results[0]?.symbol.parameters?.[0]?.type).toBe('bigint | …');
  expect.soft(JSON.stringify(results)).not.toContain(value);
  expect(await parser.parseFile(file)).toBe(parsed);
  expect(JSON.stringify(parsed)).not.toContain(value);
});

it.each([
  ['ts', 'export const secret_key: Record<string, string> = { primary: "fixture-hidden" };', '"fixture-hidden"'],
  ['ts', 'let secret_key: Map<K, V> = new Map<K, V>([["fixture-hidden", null]])', '"fixture-hidden"'],
  ['ts', 'let secret_key: Map<K, V> = new Map([["fixture-hidden", null]])', '"fixture-hidden"'],
  ['ts', 'var private_key: Map<K, () => Record<K, V>> = 123_000_000_000n as any;', '123_000_000_000n'],
  ['js', 'const label = "fixture-visible", secret_key = "fixture-hidden";', '"fixture-hidden"'],
  ['ts', 'let label = "fixture-visible", secret_key: Map<K, V> = new Map([["fixture-hidden", null]])', '"fixture-hidden"'],
  ['ts', 'class Client { secret_key?: string = "fixture-hidden"; }', '"fixture-hidden"'],
  ['ts', 'class Client { private readonly secret_key: string = "fixture-hidden"; }', '"fixture-hidden"'],
  ['js', 'class Client { #secret_key = "fixture-hidden"; label = "fixture-visible" }', '"fixture-hidden"'],
  ['js', 'class Client { static secret_key = "fixture-hidden" }', '"fixture-hidden"'],
  ['ts', 'export const count = 4096\nexport const private_key = 123_000_000_000n', '123_000_000_000n'],
  ['js', 'const count = 4096\r\nconst secret_key = "fixture-hidden";', '"fixture-hidden"'],
  ['ts', 'const count = 4096\nconst private_key: "fixture-hidden" | null = null', '"fixture-hidden"'],
  ['js', 'let secret_key = "fixture-hidden";', '"fixture-hidden"'],
  ['js', 'var private_key = 123_000_000_000;', '123_000_000_000'],
  ['ts', 'let private_key: 123_000_000_000 | null = null;', '123_000_000_000'],
  ['ts', 'var secret_key: "fixture-hidden" | undefined = undefined;', '"fixture-hidden"'],
  ['py', 'private_key = 123_000_000_000', '123_000_000_000'],
  ['py', '_secret_key = "fixture-hidden"', '"fixture-hidden"'],
  ['py', 'private_key: Literal["fixture-hidden"] = None', '"fixture-hidden"'],
  ['ts', 'let secret_key: "fixture-hidden";', '"fixture-hidden"'],
  ['py', 'private_key: Literal["fixture-hidden"]', '"fixture-hidden"'],
  ['py', 'secret_key: Literal["fixture=hidden"] = None', '"fixture=hidden"'],
  ['ts', 'const secret_key: null\n  | "fixture-hidden" = null', '"fixture-hidden"'],
  ['py', 'class Example:\n    secret_key: str = "fixture-hidden"', '"fixture-hidden"'],
])('protects copies from %s declarations through indexing: %s', async (ext, source, value) => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const { SymbolSearch } = await import('../../src/tools/intelligence/symbol-search.js');
  const file = join(root, 'declarations.' + ext);
  const annotation = ext === 'js' ? '' : ext === 'py' ? ': Literal[' + value + ']' : ': ' + value + ' | null';
  const params = 'x' + annotation + ' = ' + value + ', label = "fixture-visible", size = 4096';
  const copy = ext === 'py' ? 'def Copy(' + params + '): pass' : 'function Copy(' + params + ') {}';
  await writeFile(file, copy + '\n' + source);
  const parser = new ASTParser();
  const parsed = await parser.parseFile(file);
  const search = new SymbolSearch(parser);
  await search.buildIndex(root);
  const results = await search.search({ query: 'Copy', fuzzy: false });
  const symbol = results[0]?.symbol;
  if (ext === 'py') expect(symbol).toMatchObject({ signature: 'def Copy(…)', parameters: [] });
  else {
    expect(symbol?.signature).toContain('label = …, size = …');
    expect(symbol?.parameters?.[0]?.defaultValue).toBe('…');
    if (annotation) expect(symbol?.parameters?.[0]?.type).toContain('…');
  }
  expect(await parser.parseFile(file)).toBe(parsed);
  expect(JSON.stringify([parsed, results])).not.toContain(value.replaceAll('"', ''));
});

it.each([
  ['ts', 'const label: Record<string, string> = { tag: "fixture-visible" };'],
  ['ts', 'class Client { private readonly label = "fixture-visible" }'],
  ['js', 'class Client { #label = "fixture-visible" }'],
  ['js', 'const secret_key = count < limit, label = "fixture-visible"'],
  ['ts', 'let secret_key: Map<K, V> = new Map(), label = "fixture-visible"'],
  ['ts', 'if (secret_key === "fixture-visible") return;'],
  ['js', 'const secret_key = 4096, label = "fixture-visible";'],
  ['ts', 'let secret_key = 4096; // "fixture-visible"'],
  ['py', 'secret_key = 4096  # "fixture-visible"'],
  ['py', 'limit: Literal["fixture-visible"] = 4096'],
  ['ts', 'var label: "fixture-visible" | null = null;'],
  ['js', '// let secret_key = "fixture-visible"'],
  ['ts', 'const help = \'let secret_key = "fixture-visible"\';'],
  ['py', 'if private_key == "fixture-visible": pass'],
])('hides ordinary copies next to %s assignments: %s', async (ext, source) => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const params = 'label = "fixture-visible", size = 4096';
  const copy = ext === 'py' ? 'def Copy(' + params + '): pass' : 'function Copy(' + params + ') {}';
  const result = new ASTParser().parseContent(source + '\n' + copy, 'ordinary.' + ext);
  expect(result.symbols.find(symbol => symbol.name === 'Copy')?.signature).toContain(ext === 'py' ? 'def Copy(…)' : 'label = …, size = …');
  expect(JSON.stringify(result)).not.toContain('fixture-visible');
});

// Go has no default parameters. An import path is an indexed copy of a string.
it.each([
  'func Pair() { label, secretKey := "fixture-visible", "fixture-hidden" }',
  'const (\n secretKey, label = "fixture-hidden", "fixture-visible"\n)',
  'const secretKey = "fixture-hidden"',
  'var secretKey string = "fixture-hidden"',
  'const (\n secretKey = "fixture-hidden"\n label = "fixture-visible"\n)',
  'var (\n secretKey string = "fixture-hidden"\n label string = "fixture-visible"\n)',
  'func Example() { secretKey := "fixture-hidden"; label := "fixture-visible" }',
  'func Example() { secretKey := `fixture-hidden` }',
])('masks both Go import paths: %s', async source => {
  const { ASTParser } = await import('../../src/tools/intelligence/ast-parser.js');
  const parser = new ASTParser();
  const file = join(root, 'declarations.go');
  await writeFile(file, 'package demo\nimport "fixture-hidden"\nimport "fixture-visible"\n' +
    '// secretKey := "fixture-visible"\n' + source);
  const parsed = await parser.parseFile(file);
  expect(parsed.imports.map(item => item.source)).toEqual(['…', '…']);
  expect(await parser.parseFile(file)).toBe(parsed);
  expect(JSON.stringify(parsed)).not.toContain('fixture-hidden');
});
