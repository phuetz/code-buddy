import { glob, globSync, escape, type Path } from 'glob';
import { statSync, type Dirent } from 'node:fs';

// Keep the existing import path, but use glob/minimatch instead of braces.
// Bound all patterns before parsing, including negations and ignored patterns.
function validatePatterns(value: unknown): void {
  const patterns: unknown[] = Array.isArray(value) ? value : [value];
  if (patterns.length > 1024) throw new Error('Too many glob patterns (maximum 1024).');
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') throw new TypeError('Glob patterns must be strings.');
    if (pattern.length > 4096) throw new Error('Glob pattern too long (maximum 4096 characters).');
    let groups = 0;
    for (const char of pattern) {
      if ((char === '{' || char === '(') && ++groups > 64) {
        throw new Error('Glob pattern too complex (maximum 64 groups).');
      }
    }
  }
}

interface Options {
  cwd?: string;
  ignore?: string[];
  dot?: boolean;
  absolute?: boolean;
  onlyFiles?: boolean;
  followSymbolicLinks?: boolean;
  objectMode?: boolean;
  stats?: boolean;
  suppressErrors?: boolean;
  deep?: number;
}

interface Entry {
  name: string;
  path: string;
  dirent: Pick<Dirent, 'isFile' | 'isDirectory' | 'isSymbolicLink'>;
  stats?: { size: number };
}

function prepare(patterns: string | string[], options: Options) {
  validatePatterns(patterns);
  if (options.ignore !== undefined) validatePatterns(options.ignore);
  const positive: string[] = [];
  const ignore = [...(options.ignore ?? [])];
  for (const pattern of typeof patterns === 'string' ? [patterns] : patterns) {
    if (pattern.startsWith('!')) ignore.push(pattern.slice(1));
    else positive.push(pattern);
  }
  return { positive, options: {
    cwd: options.cwd,
    dot: options.dot ?? false,
    follow: options.followSymbolicLinks ?? true,
    ignore,
    maxDepth: options.deep,
    withFileTypes: true as const,
  } };
}

function convert(paths: Path[], options: Options): Array<string | Entry> {
  const results: Array<string | Entry> = [];
  for (const entry of paths) {
    const filePath = options.absolute ? entry.fullpath() : entry.relativePosix();
    if (!filePath) continue;
    let stats;
    try {
      if (options.stats || (entry.isSymbolicLink() && options.followSymbolicLinks !== false)) {
        stats = statSync(entry.fullpath());
      }
    } catch (error) {
      if (options.suppressErrors) continue;
      throw error;
    }
    if (options.onlyFiles !== false && !(stats ?? entry).isFile()) continue;
    results.push(options.objectMode || options.stats ? {
      name: entry.name,
      path: filePath,
      dirent: entry,
      ...(stats ? { stats } : {}),
    } : filePath);
  }
  return results;
}

type Results<T extends Options> = T extends { objectMode: true } | { stats: true } ? Entry[] : string[];

function sync<T extends Options = Options>(patterns: string | string[], options?: T): Results<T> {
  const effective = options ?? {};
  const prepared = prepare(patterns, effective);
  return convert(globSync(prepared.positive, prepared.options), effective) as Results<T>;
}

function asyncGlob<T extends Options = Options>(patterns: string | string[], options?: T): Promise<Results<T>> {
  const effective = options ?? {};
  // Validate synchronously, as the old guarded API did.
  const prepared = prepare(patterns, effective);
  return glob(prepared.positive, prepared.options).then(paths => convert(paths, effective) as Results<T>);
}

const safeGlob = Object.assign(asyncGlob, { glob: asyncGlob, async: asyncGlob, sync, globSync: sync, escapePath: (value: string): string => escape(value) });
export default safeGlob;
