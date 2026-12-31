import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ASTParser } from '../../src/tools/intelligence/ast-parser.js';
import { DependencyAnalyzer } from '../../src/tools/intelligence/dependency-analyzer.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

const parser = new ASTParser();
const snippets = {
  py: [
    'def Read(api_key: Annotated[str, f"{raw.rstrip(\'}\') or "plumInner"}"] = None): pass',
    'def Read(x=f"{f"{name}plumInside"}"): pass',
    'def Read(x=f"plumStart {{ {name}"): pass',
    'def Read(x=f"{d[\'{\']} plumEnd }}"): pass',
    'def Read(ok = a > b, password = plumDefault, mode: str = "plumMode"): pass',
    'def Read(x = a < b, key = plumDefault): pass',
    'def Read(x = a is not b, mode=plumDefault): pass',
    'def Read(x = a in b, mode=plumDefault): pass',
    'def Read(x = lambda a, b: plumDefault): pass',
    'def Read(x = a == b, key = plumDefault): pass',
    'def Read(x = a != b, mode: str = "plumMode"): pass',
    'def Read(x = a >= b, mode=plumDefault): pass',
    'def Read(x = a <= b, mode=plumDefault): pass',
    'def Read(x = """plumStart\ndef plumFake(): pass\n"""): pass',
    'def Read(x = "plumStart\\\ndef plumFake(): pass"): pass',
    'def Read(x: Literal["plumLiteral"]) -> str: pass',
    'def Read(x = call("plumValue", other), y = plumDefault): pass',
    '@note("plumDecorated")\ndef Read(x="plumValue"): pass',
    'def Read(\n    x: str = "plumValue",\n    key=plumDefault\n): pass',
  ],
  go: [
    'func Read(x struct { A string `json:"plumField"` }) {}',
    'func Read(x struct { A string "plumField" }) {}',
    'func Read(x struct { A string `plumField\nfunc plumFake() {}\n` }) {}',
    'func Read(x [len("plumSize")]byte) {}',
  ],
  rs: [
    'pub fn Read(x: Foo<{a > b}>) -> bool {}',
    'fn Read(x: Foo<{a < b}>) {}',
    'fn Read(x: Foo<"plumValue">) {}',
    'fn Read(x: Foo<r##"plumValue\nfn plumFake() {}\n"##>) {}',
    'fn Read(x: Foo<{len("plumValue")}>) {}',
  ],
};
for (const [ext, examples] of Object.entries(snippets)) {
  const keyword = ext === 'py' ? 'def' : ext === 'go' ? 'func' : 'fn';
  const after = keyword + (ext === 'py' ? ' After(): pass' : ' After() {}');
  it.each(examples)('hides uncertain ' + ext + ' declarations locally in %s', code => {
    const result = parser.parseContent(code + '\n' + after, 'sample.' + ext);
    expect(JSON.stringify(result)).not.toContain('plum');
    expect(result.symbols.map(s => s.name)).toEqual(['Read', 'After']);
    expect(result.symbols[0]?.signature).toBe(keyword + ' Read(…)');
    expect(result.symbols[0]?.parameters?.every(p => !p.type && !p.defaultValue)).toBe(true);
    expect(result.symbols[0]?.returnType).toBeUndefined();
  });
}

it.each([
  `sep = f"'''"`, `msg = f"ok {x}"  # voir """`, `sep = t"'''"`,
  'msg = f"plumHeader {{ {name}"', 'msg = f"{d[\'{\']}plumEnd"', 'msg = f"{f"plumInner {name}"}"',
  'msg = f"plumStart {name}"; text = """plumLines\ndef plumFake(): pass\n"""',
  'msg = f"""plumStart\ndef plumFake(): pass\n"""', 'msg = "plumBroken',
])('resumes at declarations after %s', code => {
  const result = parser.parseContent(code + '\ndef After(): pass\nclass More: pass', 'sample.py');
  expect(result.symbols.map(s => s.name)).toEqual(['After', 'More']);
  expect(JSON.stringify(result)).not.toContain('plum');
});

for (const ext of ['ts', 'js', 'tsx', 'jsx']) {
  it.each([
    '"plumDefault"', '`plumTemplate ${`plumInner`}`', '/plumRegex/g', '() => "plumCallback"',
    'foo("plumCall", 123)', '["plumArray"]', '{ x: "plumObject" }', '/* plumComment */ "plumLiteral"',
    'function plumPrivate() {}', 'class plumClass {}',
  ])('indexes complete ' + ext + ' declarations with %s', value => {
    const code = 'export function $read(x = ' + value + ', ...opts) {}\nconst After = 1, Last = 2;';
    const result = parser.parseContent(code, 'sample.' + ext);
    expect(JSON.stringify(result)).not.toContain('plum');
    expect(result.symbols.map(s => s.name)).toEqual(['$read', 'After', 'Last']);
    expect(result.symbols[0]?.signature).toBe('export function $read(x = …, ...opts)');
    expect(result.symbols[0]?.parameters).toMatchObject([{ name: 'x', defaultValue: '…' }, { name: 'opts', isRest: true }]);
  });
}
for (const ext of ['tsx', 'jsx']) {
  it.each(['<>plumFragment</>', '<b>class plumText</b>', '<Button x={plumInline} />'])(
    'does not index ' + ext + ' text or expressions from %s', view => {
      const code = 'class View extends mix(' + view + ') {}\nfunction After() {}';
      const result = parser.parseContent(code, 'sample.' + ext);
      expect(result.symbols.map(s => s.name)).toEqual(['View', 'After']);
      expect(result.symbols[0]?.signature).toBe('class View extends mix(…)');
      expect(JSON.stringify(result)).not.toContain('plum');
    });
}

it('keeps callbacks, object types and return types intact', () => {
  for (const type of ['() => void', '{ f: () => void, g: () => void }', '<T>(x: T) => T']) {
    const signature = 'export function run(cb: ' + type + ', opts: Options): void';
    const [fn] = parser.parseContent(signature + ' {}', 'sample.ts').symbols;
    expect(fn?.signature).toBe(signature);
    expect(fn?.parameters).toMatchObject([{ name: 'cb', type }, { name: 'opts', type: 'Options' }]);
    expect(fn?.returnType).toBe('void');
  }
});

it('omits decorators including identifiers and indexes the real method', () => {
  const result = parser.parseContent('@note(plumClass) class Item { @note(plumField) read(@note(plumArg) value: string) {} }', 'sample.ts');
  expect(result.symbols.map(s => s.name)).toEqual(['Item', 'read']);
  expect(result.symbols[1]?.signature).toBe('read(value: string)');
  expect(JSON.stringify(result)).not.toContain('plum');
});

it('does not quote a failed compiler input', async () => {
  const mod = await import('node:module');
  const fail = vi.spyOn(mod.default.prototype, 'require').mockImplementationOnce(() => { throw Error('plumInput'); });
  try {
    const result = parser.parseContent('function Read() {}', 'sample.ts', 'typescript');
    expect(result.errors).toEqual([{ message: 'Cannot index source', severity: 'error' }]);
    expect(JSON.stringify(result)).not.toContain('plum');
  } finally { fail.mockRestore(); }
});

it('keeps a resolved but excluded import outside the graph', async () => {
  const dir = makeTmpDir('symbol-excluded-');
  try {
    await mkdir(join(dir, 'dist'));
    await writeFile(join(dir, 'dist', 'plumExcluded.ts'), 'export const item = 1;');
    await writeFile(join(dir, 'index.ts'), 'import { item } from "./dist/plumExcluded";');
    const { graph } = await new DependencyAnalyzer().analyze(dir);
    expect(graph.nodes.get(join(dir, 'index.ts'))?.dependencies).toEqual([]);
    expect(graph.edges).toEqual([]);
  } finally { await removeTmpDirAsync(dir); }
});

it('keeps ordinary Python type aliases, base classes and return annotations', () => {
  const result = parser.parseContent([
    'UserId = TypeVar("plumType")', 'class Client(Base):', '    def read(self, n: int) -> str: pass',
  ].join('\n'), 'sample.py');
  expect(result.symbols).toMatchObject([
    { name: 'UserId', type: 'type' }, { name: 'Client', type: 'class', metadata: { extends: 'Base' } },
    { name: 'read', returnType: 'str', parameters: [{ name: 'n', type: 'int' }] },
  ]);
  expect(JSON.stringify(result)).not.toContain('plum');
});

it('keeps nested function declarations without indexing a parameter initializer', () => {
  const result = parser.parseContent('function Outer(x = function plumPrivate() {}) { function Inner() {} }', 'sample.js');
  expect(result.symbols.map(s => s.name)).toEqual(['Outer', 'Inner']);
  expect(JSON.stringify(result)).not.toContain('plum');
});

it('keeps declarations after Python strings without copying literals into the index', () => {
  let count = 0;
  for (const prefix of ['', 'f', 't', 'rf', 'tr']) {
    for (const quote of ['"', "'", '"""', "'''"]) {
      const other = quote[0] === '"' ? "'''" : '"""';
      for (const comment of ['', '  # plumComment ' + other]) {
        for (const body of [other, '{{', '}}', '{{plumBraces}} {x}', other + '{x}' + other]) {
          for (const eol of ['\n', '\r\n']) {
            const literal = prefix + quote + 'plumWord' + body + quote;
            const source = [
              'TAG: Annotated[str, ' + literal + ', "plumLabel"] = None' + comment,
              'def After(n: int) -> str: pass',
              'msg = ' + literal + comment,
              'class More: pass', 'import helper', 'NEXT: int = 1',
            ].join(eol);
            const result = parser.parseContent(source, 'sample.py');
            expect(JSON.stringify(result), source).not.toContain('plum');
            expect(result.symbols.map(s => s.name), source).toEqual(['TAG', 'After', 'More', 'NEXT']);
            expect(result.symbols[0]?.metadata.valueType, source).toBeUndefined();
            expect(result.symbols[3]?.metadata.valueType).toBe('int');
            expect(result.imports[0]?.source).toBe('helper');
            count++;
          }
        }
      }
    }
  }
  expect(count).toBe(400);
});

it.each([
  `TAG: Annotated[str, f"'''{a}'''", "plumLiteral", """ " """] = None`,
  'TAG: str = "plumValue"', 'TAG: str = None # plumComment',
  'TAG: str = (\n  "plumValue"\n)',
])('omits the type of the whole assignment %s', code => {
  const result = parser.parseContent(code + '\ndef After(): pass', 'sample.py');
  expect(JSON.stringify(result)).not.toContain('plum');
  expect(result.symbols.map(s => s.name)).toEqual(['TAG', 'After']);
  expect(result.symbols[0]?.metadata.valueType).toBeUndefined();
});

it.each([
  ['py', 'def Read(n: int) -> Literal["plumWord"]: pass'],
  ['py', 'def Read(n: int) -> str: pass # plumComment'],
  ['py', 'def Read(n: int) -> Annotated[\n  str, "plumWord"]: pass'],
  ['go', 'func Read(n int) (\n  string, error) {}'],
  ['rs', 'fn Read(n: i32) -> Foo<\n  Bar> {}'],
  ['go', 'func Read(n int) string /* plumComment */ {}'],
  ['go', 'func Read(n int) struct { X int `plumField` } {}'],
  ['rs', 'fn Read(n: i32) -> i32 { n } // plumComment'],
  ['rs', 'fn Read(n: i32) -> Foo<"plumWord"> {}'],
])('omits all types from a marked %s declaration %s', (ext, code) => {
  const result = parser.parseContent(code, 'sample.' + ext);
  expect(result.symbols[0]).toMatchObject({ name: 'Read', parameters: [] });
  expect(result.symbols[0]?.signature).toMatch(/ Read\(…\)$/);
  expect(result.symbols[0]?.returnType).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain('plum');
});

it('does not expose a commented base class', () => {
  const [item] = parser.parseContent('class Read(Base): # plumComment', 'sample.py').symbols;
  expect(item?.signature).toBe('class Read');
  expect(item?.metadata.extends).toBeUndefined();
});

it.each(['', 't', 'f'])('honours a continued CRLF inside a %s string', prefix => {
  const code = 'msg = ' + prefix + '"plumStart\\\r\ndef plumFake(): pass"\r\ndef After(): pass';
  const result = parser.parseContent(code, 'sample.py');
  expect(result.symbols.map(s => s.name)).toEqual(['After']);
  expect(result.symbols[0]?.range.start.offset).toBe(code.indexOf('def After'));
});

it.each(['{ x = plumDefault }', '[x = plumDefault]'])('masks binding defaults in %s', binding => {
  const result = parser.parseContent('function read(' + binding + ') {}', 'sample.ts');
  const expected = binding.replace('plumDefault', '…');
  expect(result.symbols[0]).toMatchObject({ signature: 'function read(' + expected + ')', parameters: [{ name: expected }] });
  expect(JSON.stringify(result)).not.toContain('plum');
});

it('keeps plain Go and Rust annotations', () => {
  for (const [file, code, type] of [
    ['sample.go', 'func Read(n int) int { return n }', 'int'],
    ['sample.rs', 'pub fn Read(n: i32) -> i32 { n }', 'i32'],
  ] as const) {
    expect(parser.parseContent(code, file).symbols[0]).toMatchObject({
      name: 'Read', parameters: [{ name: 'n', type }], returnType: type,
    });
  }
});

it('does not index apparent declarations inside nested Python triple quotes', () => {
  for (const prefix of ['f', 't', 'rf', 'tr']) {
    for (const quote of ['"""', "'''"]) {
      const inner = quote + '\r\ndef plumFake(x: plumType): pass\r\nimport plumModule\r\n' + quote;
      const source = [
        'DOC = ' + prefix + quote + '{{ok}} {' + inner + '}' + quote,
        'def After(): pass',
      ].join('\r\n');
      const result = parser.parseContent(source, 'sample.py');
      expect(JSON.stringify(result), source).not.toContain('plum');
      expect(result.symbols.map(s => s.name)).toEqual(['DOC', 'After']);
      expect(result.symbols[1]?.range.start.offset).toBe(source.indexOf('def After'));
    }
  }
});

it.each([
  `f"""{d['{']}"""`,
  `f"hello {'''\ndef plumFake(): pass\n'''}"`,
  `t"hello {'''\ndef plumFake(): pass\n'''}"`,
  `f"""}} {"""\ndef plumFake(): pass\n"""}"""`,
  `f"{x # """ { plumComment\n}"`,
  `rf"{f"{d['{']}" # } " \n}"`,
])('keeps real headers after a Python replacement field in %s', literal => {
  for (const comment of ['', '# """']) {
    const code = [
      'msg = ' + literal, 'def First(): pass', 'class Second: pass', 'import helper', comment,
      'doc = """', 'import plumModule', 'def plumHidden(): pass', '"""', 'def After(): pass',
    ].join('\n');
    const result = parser.parseContent(code, 'sample.py');
    expect(JSON.stringify(result), code).not.toContain('plum');
    expect(result.symbols.map(s => s.name)).toEqual(['First', 'Second', 'After']);
    expect(result.imports.map(i => i.source)).toEqual(['helper']);
  }
});

it('masks the remaining text when Python interpolation is too deep', () => {
  const code = 'msg = ' + 'f"{'.repeat(100) + 'x' + '}"'.repeat(100) + '\ndef Hidden(): pass';
  expect(parser.parseContent(code, 'sample.py').symbols).toEqual([]);
});

it('distinguishes format text from comments and resumes after an unfinished single line', () => {
  const code = [
    'msg = f"{value:#0{width}x}"', 'def AfterFormat(): pass',
    'msg = f"plumIncomplete', 'def AfterLine(): pass',
  ].join('\n');
  const result = parser.parseContent(code, 'sample.py');
  expect(JSON.stringify(result)).not.toContain('plum');
  expect(result.symbols.map(s => s.name)).toEqual(['AfterFormat', 'AfterLine']);
});

it.each(["{'k': ", 'items[1: ', '(lambda x: '])('counts nesting inside Python fields starting with %s', start => {
  const close = start.startsWith('{') ? '}' : start.startsWith('(') ? ')' : ']';
  const code = `msg = f"{ ${start}'''\ndef plumFake(): pass\n'''${close} }"\ndef After(): pass`;
  const result = parser.parseContent(code, 'sample.py');
  expect(result.symbols.map(s => s.name)).toEqual(['After']);
  expect(JSON.stringify(result)).not.toContain('plum');
});

it.each([32, 33])('bounds nested format fields in a single Python string at %i', count => {
  const code = 'msg = f"' + '{value:'.repeat(count) + 'x' + '}'.repeat(count) + '"\ndef After(): pass';
  expect(parser.parseContent(code, 'sample.py').symbols.map(s => s.name)).toEqual(count === 32 ? ['After'] : []);
});
