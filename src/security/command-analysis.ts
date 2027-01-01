import fs from 'node:fs';
import path from 'node:path';
import { parseShellCommand, type ParsedCommand } from './bash-parser.js';
import { knownCommand, movesDirectory, readOption } from './command-forms.js';
import { expandHomeReferences, foldedCommand, programName } from './normalized-command-paths.js';
import { exactPath, restrictionPath, pathForPlatform } from './path-comparison.js';
import { canonicalViaExistingAncestor, createPathLookup } from './protected-project-paths.js';
import { getHomeDirectories } from './secret-files.js';

// Resolve the existing prefix before each parent step, including dangling links.
export function commandPath(directory: string, token: string, platform = process.platform) {
  const paths = pathForPlatform(platform);
  const normalized = paths.resolve(directory, token);
  if (platform !== process.platform) return { normalized, canonical: normalized };
  const parts = token.split(platform === 'win32' ? /[\\/](?=\.\.(?:[\\/]|$))/ : /\/(?=\.\.(?:\/|$))/);
  let canonical = /^\.\.(?:[/\\]|$)/.test(token) ? canonicalViaExistingAncestor(directory) ?? directory : directory;
  for (const [i, part] of parts.entries()) {
    const next = paths.resolve(canonical, i ? part : part || (paths.isAbsolute(token) ? paths.sep : '.'));
    canonical = canonicalViaExistingAncestor(next) ?? next;
  }
  return { normalized, canonical };
}

type Scope = NonNullable<ParsedCommand['scope']>;
type Entry = ReturnType<typeof commandPath> & { token: string; directory: boolean; index: number };

// Additional words may only deny. Preserve native separators as well as escaped letters.
function uncertainWords(text: string) {
  const literal = foldedCommand(text).replace(/\$(?=["'])|["']/g, '');
  const groups = [...new Set([literal, literal.replace(/[\\`^]/g, '')])].flatMap(value =>
    value.split(/[;|&<>\n()]+/).map(group => group.split(/[^\p{L}\p{N}_./\\:@~$%?*+[\]{},=-]+/u).filter(Boolean))
      .filter(group => group.length));
  for (const group of [...groups]) {
    if (group.some(word => word.includes(','))) groups.push(group.flatMap(word => word.split(',').filter(Boolean)));
  }
  return groups;
}

export function analyzeShellCommand(text: string, cwd = process.cwd(), shell?: string, platform = process.platform) {
  const parsed = parseShellCommand(text, { shell }, false);
  function checkSize(size: number) {
    if (size > 128) throw new Error('Shell directory alternatives limit exceeded');
  }
  const paths = pathForPlatform(platform);
  const base = paths.isAbsolute(cwd) ? cwd : getHomeDirectories(platform)[0] ?? paths.resolve(cwd);
  type Directory = ReturnType<typeof commandPath>;
  const scopes = new Map<Scope, Directory[]>();
  const incoming = new Map<Scope, string | null>();
  const root: Scope = {};
  const fallback = parsed.warnings.length || (platform === 'win32' && shell === 'sh') ? uncertainWords(text) : [];
  const variants = new Set([text, foldedCommand(text), expandHomeReferences(text, platform)]);
  const commands = parsed.commands.flatMap(segment => {
    const { command, args, directories = [], scope = root, pathOptions, operands = args } = segment;
    const name = programName(command);
    const previous = scopes.get(scope);
    const starts = previous ?? (scope.parent && scopes.get(scope.parent)) ?? [{ canonical: base, normalized: base }];
    const next = new Map<string, Directory>();
    const retain = (dir: Directory) => next.set(dir.normalized + '\0' + dir.canonical, dir);
    const cd = /^(cd|pushd|set-location)$/.test(name);
    const conditional = ['|', '&&', '||'].includes(incoming.get(scope) ?? '');
    if (!segment.launcher) incoming.set(scope, segment.connector);
    const results = starts.map(start => {
      const entries: Entry[] = [];
      let directory = start;
      function add(value: string, index: number, move = false) {
        const token = expandHomeReferences(value, platform);
        const file = commandPath(directory.canonical, token, platform);
        file.normalized = paths.resolve(directory.normalized, token);
        entries.push({ ...file, token, directory: move, index });
        variants.add(file.normalized).add(file.canonical);
        if (move) directory = file;
      }
      if (!previous) for (const dir of scope.directories ?? []) add(dir, -1, true);
      // A standalone cd followed by && is the only case where success is required.
      if (!cd || directories.length || conditional || segment.connector !== '&&') retain(directory);
      for (const value of segment.assignments ?? []) if (value) add(value, -1);
      for (const target of segment.redirects ?? []) add(target, -1);
      for (const dir of directories) add(dir, -1, true);
      add(command, -1);
      if (cd && !args.length) add('~', -1, true);
      for (const [index, word] of args.entries()) {
        const option = pathOptions?.get(index);
        if (option) {
          const [key, value] = option;
          add(value.replace(/^@/, ''), index, cd || movesDirectory(name, key));
        } else {
          add(word, index, cd && !word.startsWith('-'));
          if (word.includes('=')) add(word.slice(word.indexOf('=') + 1), index);
          if (parsed.warnings.length && /^-[a-z]@?./i.test(word)) add(word.replace(/^-.@?/, ''), index);
        }
      }
      if (cd && !directories.length) retain(directory);
      return { ...segment, name, cwd: directory.canonical, lexicalCwd: directory.normalized, paths: entries, operands };
    });
    checkSize(next.size);
    scopes.set(scope, [...next.values()]);
    return results;
  });
  const uncertain: Entry[] = [];
  const uncertainDirs = new Set([base]);
  if (fallback.length) {
    for (const segment of parsed.commands) fallback.push([segment.command, ...segment.args]);
    for (const match of foldedCommand(text).matchAll(/(?<=^|[\s"'])(?=(cd|pushd|set-location|-C|--chdir|--directory)?(?:\s*|=)\$?(?:"([^"]+)"|'([^']+)'))/gi)) {
      fallback.push([match[1] ?? '', match[2] ?? match[3]!]);
    }
  }
  for (const group of fallback) {
    let program = '';
    for (const [i, word] of group.entries()) {
      const prev = group[i - 1] ?? '';
      const move = prev === '-C' || /^(cd|pushd|set-location|--chdir|--directory)$/i.test(prev);
      const change = word.match(/^(?:--(?:chdir|directory)=|-C)(.+)$/)?.[1];
      if (!word.startsWith('-') && !move) program = programName(word);
      const option = word.startsWith('-') && readOption(program, word);
      const attached = option && option.kind === 'path' ? option.attached?.replace(/^@/, '') : '';
      for (const value of new Set([word, ...word.split(/[=,{}[\]]/), change, attached, word.replace(/^-[a-z0-9]+?@?(?=\.|[/\\])/i, '')])) {
        if (!value) continue;
        const token = expandHomeReferences(value, platform);
        const directory = move && value === word || value === change;
        for (const dir of [...uncertainDirs]) {
          const file = commandPath(dir, token, platform);
          variants.add(file.normalized).add(file.canonical);
          uncertain.push({ ...file, token, directory, index: i });
          if (directory) uncertainDirs.add(file.canonical);
          checkSize(uncertainDirs.size);
        }
      }
    }
  }
  for (const entry of uncertain) if (entry.directory) uncertainDirs.add(entry.normalized);
  return { ...parsed, base, roots: projectRoots(base), spelled: new Map<string, string[]>(), commands, fallback, uncertain, uncertainDirs, variants: [...variants] };
}

export type CommandAnalysis = ReturnType<typeof analyzeShellCommand>;

export function* refusalWords(analysis: Pick<CommandAnalysis, 'fallback'>) {
  for (const words of analysis.fallback) {
    for (const [i, word] of words.entries()) {
      const args = words.slice(i + 1);
      for (const token of new Set([word, ...word.split(/[^\p{L}\p{N}_./\\:-]+/u)])) {
        if (!token) continue;
        const name = programName(token), operands: string[] = [];
        const position: { verbIndex?: number } = {};
        knownCommand(name, args, operands, undefined, position);
        yield { name, args, operands, ...position };
      }
    }
  }
}

/** The working directory, then each parent that holds a project, up to the home directory. */
export function projectRoots(directory: string): string[] {
  const { spelling } = createPathLookup();
  const roots = [directory], homes = getHomeDirectories().map(spelling);
  for (let dir = directory; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const name = spelling(dir);
    if (homes.some(home => exactPath(name).same(home))) break;
    if (dir !== directory && ['.codebuddy', '.git'].some(marker => fs.existsSync(path.join(dir, marker)))) roots.push(dir);
  }
  return roots;
}

type Option = { key: string; value?: string };

/** Options with their values, and operands in order. An unknown option keeps each of its possible readings. */
function readWords(name: string, args: string[], rule: boolean) {
  const options: { word: string; readings: Option[][] }[] = [], operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '--') continue;
    if (!/^-./.test(word)) { operands.push(word); continue; }
    const known = readOption(name, word, operands[0]);
    const long = known?.key === word || word.startsWith('--');
    const end = word.length - 1 - (known?.attached?.length ?? 0);
    const ends = long ? [(word + '=').indexOf('=') - 1] : known ? [end] : [...word].map((_, n) => n).slice(1);
    const readings: Option[][] = ends.map(n => [
      ...(long ? [] : [...word.slice(1, n)].map(letter => ({ key: '-' + letter }))),
      { key: long ? word.slice(0, n + 1) : '-' + word[n], value: word.slice(n + 1).replace(/^=/, '') || undefined },
    ]);
    const last = readings.at(-1)!.at(-1)!;
    if (known && known.kind !== 'flag') last.value ??= args[++i];
    else if (!known && !rule) {
      last.value ??= args[i + 1];
      for (const reading of readings) if (reading.at(-1)!.value) operands.push(reading.at(-1)!.value!);
    }
    options.push({ word, readings });
  }
  return { options, operands };
}

export type RefusableCommands = Pick<CommandAnalysis, 'fallback' | 'uncertainDirs' | 'spelled' | 'roots'> & {
  commands: Pick<CommandAnalysis['commands'][number], 'name' | 'args' | 'cwd' | 'lexicalCwd'>[];
};

/**
 * The one test for every operator refusal. It holds when the program, the options and the
 * operands of the rule are present, operands in the same order, however the options are
 * grouped and the paths are written. A prefix also covers what its folder contains.
 */
export function refusedByRule([first, ...rule]: string[], analysis: RefusableCommands, prefix = false, roots = analysis.roots): boolean {
  if (!first || (!rule.length && !prefix) || [first, ...rule].join(' ').length > 500) return false;
  const tests = new Map<string, RegExp>();
  function matches(word: string, token: string) {
    let test = tests.get(token);
    if (!test) tests.set(token, test = new RegExp('^' + token.replace(/[\\^$.*+?()[\]{}|]/g, c => c === '*' ? '[^]*' : c === '?' ? '[^]' : '\\' + c) + '$'));
    return test.test(word);
  }
  function spellings(dir: string, word: string): string[] {
    const key = dir + '\0' + word;
    let paths = analysis.spelled.get(key);
    if (!paths) analysis.spelled.set(key, paths = [...new Set(Object.values(commandPath(dir, expandHomeReferences(word))))]);
    return paths;
  }
  function refused(name: string, args: string[], dirs: string[]): boolean {
    if (!matches(name, programName(first!))) return false;
    // Git alone reads the options written before its verb as its own.
    if (name === 'git' && rule[0] && !rule[0].startsWith('-')) {
      const verb = args.findIndex(arg => matches(arg, rule[0]!));
      if (verb < 0) return false;
      args = args.slice(verb);
    }
    const wanted = readWords(name, rule, true), given = readWords(name, args, false);
    const same = (word: string, token: string) => matches(word, token) ||
      roots.some(root => spellings(root, token).some(target => dirs.some(dir => spellings(dir, word).some(file =>
        matches(restrictionPath(file).key, restrictionPath(target).key) || (prefix && restrictionPath(file).inside(target))))));
    const present = given.options.flatMap(option => option.readings.flat());
    let next = 0;
    return wanted.options.every(({ word, readings }) => (!readings.at(-1)!.at(-1)!.value && args.some(arg => matches(arg, word))) ||
      readings.some(reading => reading.every(({ key, value }) => present.some(option =>
        matches(option.key, key) && (value === undefined || (option.value !== undefined && same(option.value, value))))))) &&
      wanted.operands.every(token => {
        while (next < given.operands.length) if (same(given.operands[next++]!, token)) return true;
        return false;
      });
  }
  if (analysis.commands.some(c => refused(c.name, c.args, [...new Set([c.cwd, c.lexicalCwd])]))) return true;
  if (analysis.fallback.length) {
    const dirs = [...analysis.uncertainDirs];
    for (const { name, args } of refusalWords(analysis)) if (refused(name, args, dirs)) return true;
  }
  return false;
}
