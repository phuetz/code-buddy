import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UnifiedSearchTool, resetSearchInstance } from '../../src/tools/registry/search-tools.js';
import { searchFilterArgs, searchPreview } from '../../src/tools/search-diagnostics.js';
import { EnhancedSearch } from '../../src/tools/enhanced-search.js';
import { CommentWatcher } from '../../src/tools/comment-watcher.js';
import { SearchTool } from '../../src/tools/search.js';
import { removeTmpDirAsync } from '../helpers/tmp.js';

const tool = new UnifiedSearchTool();
let cwd: string;
const files = ['a.js', 'b.ts', 'c.py', 'd.md', 'e.cs', 'f.cpp', 'g.txt'];

describe('ripgrep filters from model arguments', () => {
  it.each(['standard', 'enhanced'])('prunes private basenames before %s search while retaining templates', async mode => {
    const templates = ['.env.example', '.env.sample', '.env.default', '.env.defaults', '.env.schema', '.env.template', '.env.dist'];
    const hidden = ['.env.staging', '.env.prod', '.ENV.Secret', '.env.example.bak', '.env.de', 'TOKENS.json'];
    for (const name of [...templates, ...hidden]) await writeFile(join(cwd, name), '');
    const search = new EnhancedSearch(cwd);
    const args = mode === 'standard' ? searchFilterArgs({ includeHidden: true })
      : search['buildRipgrepArgs']('fixture', { includeHidden: true });
    const globs = args.flatMap((arg, i) => ['--glob', '--iglob'].includes(arg) ? [arg, args[i + 1]!] : []);
    const result = spawnSync(search.getRipgrepPath(), ['--no-config', '--files', '--hidden', ...globs], { cwd, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const names = result.stdout.trim().split(/\r?\n/);
    expect(names).toEqual(expect.arrayContaining(templates));
    for (const name of hidden) expect(names).not.toContain(name);
  });

  it('filters full text and reference lines before shortening them', async () => {
    const text = 'fixtureWord demo://fixture:marker' + 'a'.repeat(700) + '@host';
    await writeFile(join(cwd, 'example.ts'), text);
    const result = await tool.execute({ query: 'fixtureWord', search_type: 'text' }, { cwd });
    const references = new SearchTool()['formatReferenceResults']([
      { file: 'example.ts', line: 1, column: 1, text, match: 'fixtureWord' },
    ], 'fixtureWord');
    for (const output of [result.output, references]) {
      expect.soft(output).toContain('fixtureWord');
      expect.soft(output).not.toContain('marker');
      expect.soft(output).toContain('[REDACTED]');
    }
  });

  it('keeps escaped commas in directories and nested filenames in searches and counts', async () => {
    for (const dir of ['dir,1', 'dir', '1', 'src']) {
      await mkdir(join(cwd, dir));
      await writeFile(join(cwd, dir, 'b.js'), 'nestedHit');
    }
    await writeFile(join(cwd, 'src', 'a,b.js'), 'nestedHit');
    const args = { search_type: 'text', exclude_pattern: 'dir\\,1/,**/a\\,b.js' };
    const result = await tool.execute({ ...args, query: 'nestedHit' }, { cwd });
    expect(result.output).not.toMatch(/dir,1|a,b\.js/);
    expect(result.output).toMatch(/3 matches in 3 files/);
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
    expect(empty.output).toContain('10 eligible files');
    const one = await tool.execute({ search_type: 'text', query: 'nestedHit', include_pattern: 'src/a\\,b.js' }, { cwd });
    expect(one.output).toContain('a,b.js');
    expect(one.output).toContain('1 matches');
  });

  it('filters key interiors in matches, caches, references and structured search', async () => {
    const s = new SearchTool();
    s.setCurrentDirectory(cwd);
    await writeFile(join(cwd, 'block.ts'), [
      '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', 'needle fixture-marker', 'needle second-marker',
      '-----END ' + 'OPENSSH PRIVATE KEY-----', 'needle public',
    ].join('\r\n'));
    for (const result of [await s.search('needle'), await s.search('needle'), await s.findReferences('needle')]) {
      expect(result.output).toContain('needle public');
      expect(JSON.stringify(result)).not.toContain('marker');
    }
    expect(await s.searchText('needle')).toMatchObject([{ line: 5, text: 'needle public' }]);
    expect(await s.searchText('needle', { maxResults: 1 })).toMatchObject([{ line: 5, text: 'needle public' }]);
    expect(await s.searchText('needle.*marker', { regex: true })).toEqual([]);
    expect(await s.searchText('needle fixture-marker\\nneedle second-marker')).toEqual([]);
  });

  it('filters streaming events and the enhanced search cache before returning matches', async () => {
    await writeFile(join(cwd, 'stream.ts'), [
      '-----BEGIN ' + 'PRIVATE KEY-----', 'needle fixture-marker',
      '-----END ' + 'PRIVATE KEY-----', 'needle public',
    ].join('\n'));
    const search = new EnhancedSearch(cwd);
    const events: unknown[] = [];
    search.on('match', hit => events.push(hit));
    for (const cached of [false, true]) {
      const { results, stats } = await search.search('needle', { wholeWord: true });
      expect(stats.cached).toBe(cached);
      expect(results).toMatchObject([{ line: 4, text: 'needle public' }]);
    }
    expect(events).toMatchObject([{ line: 4, text: 'needle public' }]);
  });

  it('filters comment excerpts in the project scanner and its direct file reader', async () => {
    const file = join(cwd, 'comments.ts');
    await writeFile(file, [
      '-----BEGIN ' + 'PRIVATE KEY-----', '// AI: fixture-marker', '-----END ' + 'PRIVATE KEY-----', '// AI: public',
    ].join('\n'));
    const watcher = new CommentWatcher(cwd);
    for (const results of [await watcher.scanProject(), await watcher.scanFile(file)]) {
      expect(results).toMatchObject([{ line: 4, content: 'public' }]);
    }
  });

  it('keeps comma paths and include wildcards narrow in ripgrep and counts', async () => {
    await mkdir(join(cwd, 'dir,1'));
    for (const name of ['dir,1/b.js', 'a,b,c.js', 'a,test.js']) {
      await writeFile(join(cwd, name), 'targetWord');
    }
    for (const [pattern, count] of [['dir\\,1/b.js', 1], ['dir\\,1/**', 1], ['a\\,*.js', 2], ['a\\,b\\,c.js', 1]]) {
      const args = { search_type: 'text', include_pattern: pattern };
      const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd });
      expect(result.output).toContain(count + ' matches');
      expect(result.output).not.toContain('a.js:');
      const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
      expect(empty.output).toContain(count + ' eligible files');
    }
  });

  it('limits a literal comma search to the named file', async () => {
    await writeFile(join(cwd, 'a,b.js'), 'targetWord');
    const args = { search_type: 'text', include_pattern: 'a\\,b.js' };
    const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd });
    expect(result.output).toContain('a,b.js');
    expect(result.output).not.toContain('a.js:');
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
    expect(empty.output).toContain('1 eligible files');
  });

  it.runIf(process.platform === 'win32')('excludes mixed directories in real searches and counts', async () => {
    for (const name of ['dist', 'build', 'out']) {
      await mkdir(join(cwd, name));
      await writeFile(join(cwd, name, 'omitted.ts'), 'targetWord');
    }
    const args = { search_type: 'text', exclude_pattern: 'dist\\,build,out' };
    const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd });
    expect(result.output).toContain('a.js');
    expect(result.output).not.toContain('omitted.ts');
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
    expect(empty.output).toContain('7 eligible files');
  });

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'search-filters-'));
    for (const file of files) await writeFile(join(cwd, file), 'targetWord');
  });
  afterEach(async () => {
    resetSearchInstance();
    await removeTmpDirAsync(cwd);
  });

  it.each([
    ['javascript', 'a.js'], ['TypeScript', 'b.ts'], ['python', 'c.py'],
    ['markdown', 'd.md'], ['csharp', 'e.cs'], ['C#', 'e.cs'], ['C++', 'f.cpp'], ['js', 'a.js'],
  ])('supports %s with real ripgrep', async (type, file) => {
    const result = await tool.execute({ query: 'targetWord', search_type: 'text', file_types: [type] }, { cwd });
    expect(result.success, result.error).toBe(true);
    expect(result.output).toContain(file);
    expect(result.output).not.toContain('g.txt');
  });

  it.each(['*.ts,*.js', '*.{ts,js}', '*.{ts,js}, *.py'])('searches and counts the same files for %s', async pattern => {
    const args = { search_type: 'text', include_pattern: pattern };
    const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd });
    expect(result.output).toContain('a.js');
    expect(result.output).toContain('b.ts');
    expect(result.output).not.toContain('g.txt');
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
    expect(empty.output).toContain(`${pattern.includes('py') ? 3 : 2} eligible files`);
  });

  it('uses Windows directory separators for search and counts with the bundled binary', async () => {
    await mkdir(join(cwd, 'src', 'a'), { recursive: true });
    await writeFile(join(cwd, 'src', 'a', 'chosen.ts'), 'targetWord');
    await mkdir(join(cwd, 'other', 'src', 'a'), { recursive: true });
    await writeFile(join(cwd, 'other', 'src', 'a', 'wrong.ts'), 'targetWord');
    const args = { search_type: 'text', include_pattern: 'src\\{a,b}\\*.ts' };
    const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd });
    expect(result.output).toContain('chosen.ts');
    expect(result.output).not.toContain('b.ts');
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd });
    expect(empty.output).toContain('1 eligible files');
  });

  it('keeps escaped commas and character classes, and excludes protected files last', () => {
    const args = searchFilterArgs({ includePattern: 'a\\,b.js, *[x,y].ts, *.{js,ts}', excludePattern: '*.log, *.bak' });
    expect(args).toEqual(expect.arrayContaining(['a\\,b.js', '*[x,y].ts', '*.{js,ts}', '!*.log', '!*.bak']));
    expect(args.indexOf('!.git/**')).toBeGreaterThan(args.indexOf('!*.bak'));
  });

  it('keeps escaped punctuation and normalizes excluded paths', () => {
    const args = searchFilterArgs({ includePattern: 'a\\,b,c\\[1\\]', excludeFiles: ['sub\\file.ts'] });
    expect(args).toEqual(expect.arrayContaining(['a\\,b', 'c\\[1\\]', '!sub/file.ts']));
  });

  it('anchors globs and counts at the selected directory even through an alias', async () => {
    await mkdir(join(cwd, 'project', 'src'), { recursive: true });
    await writeFile(join(cwd, 'project', 'src', 'chosen.ts'), 'targetWord');
    const alias = join(cwd, 'alias');
    await symlink(join(cwd, 'project'), alias, 'junction');
    const args = { search_type: 'text', include_pattern: 'src/**' };
    const result = await tool.execute({ ...args, query: 'targetWord' }, { cwd: alias });
    expect.soft(result.output).toContain('chosen.ts');
    const empty = await tool.execute({ ...args, query: 'absent' }, { cwd: alias });
    expect(empty.output).toContain('1 eligible files');
  });

  it('does not silently widen an unknown type', async () => {
    const result = await tool.execute({ query: 'targetWord', file_types: ['unknownfixturetype'] }, { cwd });
    expect(result.success).toBe(false);
    expect(result.error).toContain('unknownfixturetype');
  });
});

it.each(['win32', 'linux'])('handles directory lists and literal commas on %s', platform => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    expect(searchFilterArgs({ includePattern: 'src/a\\,b.js', excludePattern: '**/a\\,b.js,dir\\,1/' }))
      .toEqual(expect.arrayContaining(['src/a\\,b.js', '!**/a\\,b.js', '!dir\\,1/']));
    const args = searchFilterArgs({ excludePattern: 'dist\\,build\\,out', includePattern: 'a\\,b\\,c\\,d' });
    if (platform === 'win32') {
      expect(args).toEqual(expect.arrayContaining(['!dist/', '!build/', '!out', 'a/', 'b/', 'c/', 'd']));
    } else {
      expect(args).toEqual(expect.arrayContaining(['!dist\\,build\\,out', 'a\\,b\\,c\\,d']));
    }
    expect(searchFilterArgs({ includePattern: 'a\\,b.js, *.{ts,js}' })).toContain('a\\,b.js');
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it('handles mixed Windows directory lists without splitting a literal comma in one filename', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    expect(searchFilterArgs({ excludePattern: 'dist\\,build,out' })).toEqual(
      expect.arrayContaining(['!dist/', '!build', '!out']),
    );
    expect(searchFilterArgs({ excludePattern: 'dist,build\\,out' })).toEqual(
      expect.arrayContaining(['!dist', '!build/', '!out']),
    );
    expect(searchFilterArgs({ excludePattern: 'dist\\,*.{ts,js}' })).toEqual(
      expect.arrayContaining(['!dist/', '!*.{ts,js}']),
    );
    expect(searchFilterArgs({ includePattern: 'a\\,b.js' })).toContain('a\\,b.js');
    expect(searchFilterArgs({ excludePattern: 'dist\\,build,c\\[1\\]' })).toEqual(
      expect.arrayContaining(['!dist/', '!build', '!c\\[1\\]']),
    );
    expect(searchFilterArgs({ includePattern: 'a\\,b.js, c\\[1\\]' })).toEqual(
      expect.arrayContaining(['a\\,b.js', 'c\\[1\\]']),
    );
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

describe('whole file search decisions', () => {
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'search-lines-')); });
  afterEach(async () => { await removeTmpDirAsync(cwd); });

  it.each(['utf8', 'utf16le', 'utf16be'])('verifies first and private lines via ripgrep in %s with BOM', async encoding => {
    const text = '\uFEFFneedle public été\r\n-----BEGIN ' + 'PRIVATE KEY-----\r\nneedle fixture-marker\r\n-----END ' + 'PRIVATE KEY-----\r\n';
    const bytes = Buffer.from(text, encoding === 'utf8' ? 'utf8' : 'utf16le');
    await writeFile(join(cwd, 'example.cs'), encoding === 'utf16be' ? bytes.swap16() : bytes);
    const search = new SearchTool();
    search.setCurrentDirectory(cwd);
    expect(await search.searchText('needle')).toMatchObject([{ line: 1, text: 'needle public été' }]);
  });

  it('masks even a matching prefix when the encoding is invalid', async () => {
    await writeFile(join(cwd, 'broken.cs'), Buffer.concat([Buffer.from('needle public\n'), Buffer.from([0xff])]));
    const hit = { file: 'broken.cs', line: 1, text: 'needle public', match: 'needle' };
    expect(searchPreview(cwd).accept(hit)).toBe(true);
    expect(hit).toMatchObject({ text: '[REDACTED: unable to verify file]', match: '[REDACTED]' });
  });

  const begin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const end = '-----END ' + 'PRIVATE KEY-----';
  it.each([
    ['tail', ['needle fixture-marker', end, 'needle public']],
    ['colored', [begin, 'needle fixture-marker', end, 'needle public']
      .map(line => line.replace('PRIVATE', '\x1b[31mPRIVATE\x1b[0m'))],
    ['open', ['needle public', begin, 'needle fixture-marker']],
  ] as const)('protects %s before events, limits and caches', async (_, lines) => {
    await writeFile(join(cwd, 'block.ts'), lines.join('\r\n'));
    const basic = new SearchTool();
    basic.setCurrentDirectory(cwd);
    const search = new EnhancedSearch(cwd);
    const events: unknown[] = [];
    search.on('match', hit => events.push(hit));
    for (const cached of [false, true]) {
      const result = await basic.search('needle');
      expect.soft(result.output).toContain('needle public');
      expect.soft(JSON.stringify(result)).not.toContain('marker');
      const response = await search.search('needle');
      expect(response.stats.cached).toBe(cached);
      expect.soft(response.results).toMatchObject([{ text: 'needle public' }]);
    }
    expect.soft(events).toMatchObject([{ text: 'needle public' }]);
    expect(await basic.searchText('needle')).toMatchObject([{ text: 'needle public' }]);
  });

  it('counts public matches only, across files', async () => {
    for (const file of ['one.ts', 'two.ts']) {
      await writeFile(join(cwd, file), [begin, 'needle fixture-marker', end, 'needle public'].join('\n'));
    }
    const search = new EnhancedSearch(cwd);
    const events: unknown[] = [];
    search.on('match', hit => events.push(hit));
    const { results, stats } = await search.search('needle', { maxResults: 1 });
    expect(results).toMatchObject([{ line: 4, text: 'needle public' }]);
    expect(stats.matchCount).toBe(1);
    expect(events).toEqual(results);
  });

  it('respects whole words and case in public text', async () => {
    await writeFile(join(cwd, 'public.ts'), '// Load private key from disk\nconst TITLE = "PRIVATE KEY";');
    const basic = new SearchTool();
    basic.setCurrentDirectory(cwd);
    const search = new EnhancedSearch(cwd);
    for (const options of [{ wholeWord: true }, { wholeWord: true, caseSensitive: true }]) {
      const query = options.caseSensitive ? 'private key' : 'key';
      const expected = options.caseSensitive ? [{ line: 1, match: 'private key' }] : [{ match: 'key' }, { match: 'KEY' }];
      expect.soft(await basic.searchText(query, options)).toMatchObject(expected);
      expect.soft((await search.search(query, options)).results).toMatchObject(expected);
    }
    expect((await basic.findReferences('key')).output).toContain('Load private key');
  });

  it('checks one snapshot per file, including multiline results and stale text', async () => {
    const file = 'snapshot.txt';
    const preview = searchPreview(cwd);
    const original = 'public\n' + begin + '\nfixture-marker\n' + end + '\nlast';
    await writeFile(join(cwd, file), original);
    const hit = { file, line: 1, match: 'public', text: 'public' };
    expect(preview.accept(hit)).toBe(true);
    await writeFile(join(cwd, file), 'public\nother\nfixture-marker\nother\nchanged');
    expect(preview.accept({ ...hit, line: 3, text: 'fixture-marker' })).toBe(false);
    expect(preview.accept({ ...hit, text: original })).toBe(false);
    const stale = { ...hit, line: 5, text: 'changed', match: 'changed' };
    expect(preview.accept(stale)).toBe(true);
    expect(stale.match).toBe('[REDACTED]');
    expect(stale.text).not.toContain('changed');
    const fresh = { ...hit, line: 5, text: 'changed', match: 'changed' };
    expect(searchPreview(cwd).accept(fresh)).toBe(true);
    expect(fresh.text).toBe('changed');
  });

  it('never exposes unchecked large files', async () => {
    await writeFile(join(cwd, 'large.txt'), 'needle fixture-marker\n' + 'x'.repeat(1024 * 1024));
    const basic = new SearchTool();
    basic.setCurrentDirectory(cwd);
    for (const hits of [await basic.searchText('needle'), (await new EnhancedSearch(cwd).search('needle')).results]) {
      expect(hits).toMatchObject([{ text: expect.stringContaining('[REDACTED'), match: '[REDACTED]' }]);
    }
  });
});

it.each(['win32', 'linux'])('resolves escaped paths per item on %s', platform => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    for (const pattern of ['dir\\,1/b.js', 'dir\\,1/**', 'a\\,*.js', 'a\\,b\\,c.js']) {
      expect.soft(searchFilterArgs({ includePattern: pattern })).toContain(pattern);
    }
    expect.soft(searchFilterArgs({ excludePattern: 'dir\\,1/b.js' })).toContain('!dir\\,1/b.js');
    const mixed = searchFilterArgs({ excludePattern: 'dist\\,build/,dir\\,1/**' });
    expect(mixed).toEqual(expect.arrayContaining(platform === 'win32'
      ? ['!dist/', '!build/', '!dir\\,1/**'] : ['!dist\\,build/', '!dir\\,1/**']));
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});

it.each(['linux', 'win32'])('matches the documented glob table on %s', platform => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const cases: [string, string[], string[], string[]?][] = [
    ['a,b', ['a', 'b'], ['a', 'b']],
    ['a, b', ['a', 'b'], ['a', 'b']],
    ['a\\,b', ['a\\,b'], ['a\\,b'], ['a/', 'b']],
    ['foo\\,bar/', ['foo\\,bar/'], ['foo\\,bar/'], ['foo/', 'bar/']],
    ['a\\,b\\,c', ['a\\,b\\,c'], ['a/', 'b/', 'c']],
    ['a\\,b.js', ['a\\,b.js'], ['a\\,b.js']],
    ['dir\\,1/', ['dir\\,1/'], ['dir\\,1/']],
    ['dist\\,*.ts', ['dist\\,*.ts'], ['dist\\,*.ts'], ['dist/', '*.ts']],
    ['a\\,*.js', ['a\\,*.js'], ['a\\,*.js'], ['a/', '*.js']],
    ['.next\\,*.ts', ['.next\\,*.ts'], ['.next\\,*.ts'], ['.next/', '*.ts']],
    ['packages\\app\\,*.ts', ['packages/app\\,*.ts'], ['packages/app\\,*.ts'], ['packages/app/', '*.ts']],
    ['packages\\app\\, .next\\, **/*.{ts,js}', ['packages/app\\, .next\\, **/*.{ts,js}'],
      ['packages/app\\, .next\\, **/*.{ts,js}'], ['packages/app/', '.next/', '**/*.{ts,js}']],
    ['.next\\,b.js', ['.next\\,b.js'], ['.next\\,b.js']],
    ['packages\\app\\,1/', ['packages/app\\,1/'], ['packages/app\\,1/']],
    ['dir\\,1/b.js', ['dir\\,1/b.js'], ['dir\\,1/b.js']],
    ['dist\\, *.{ts,js}', ['dist\\, *.{ts,js}'], ['dist\\, *.{ts,js}'], ['dist/', '*.{ts,js}']],
    ['.next\\,dist\\', ['.next/', 'dist/'], ['.next/', 'dist/']],
    ['packages\\app\\, packages\\lib\\', ['packages/app/', 'packages/lib/'], ['packages/app/', 'packages/lib/']],
    ['src\\{x,y}\\*.ts,src\\[x,y].ts', ['src/{x,y}/*.ts', 'src/[x,y].ts'], ['src/{x,y}/*.ts', 'src/[x,y].ts']],
    ['foo[,]bar/', ['foo[,]bar/'], ['foo[,]bar/']],
  ];
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    for (const [pattern, posix, win, winExclude = win] of cases) {
      for (const exclude of [false, true]) {
        const expected = platform === 'linux' ? posix : exclude ? winExclude : win;
        const args = searchFilterArgs(exclude ? { excludePattern: pattern } : { includePattern: pattern });
        expect.soft(args.slice(1, args.indexOf('!.git/**') - 1), pattern)
          .toEqual(expected.flatMap(item => ['--glob', exclude ? '!' + item : item]));
      }
    }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
