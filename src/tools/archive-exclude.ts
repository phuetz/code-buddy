/**
 * Exclude patterns of archive creation, shared by the ZIP and TAR writers.
 *
 * Paths are entry names with `/`. A pattern may match anywhere from a segment
 * boundary to a segment boundary, so `private` or `private/*` leaves out the
 * whole subtree and `*.log` applies at every depth.
 * Supported: `*`, `**`, `?`, `[...]`, `{a,b}`.
 */
export function buildExcludeMatcher(
  patterns: readonly string[],
  windows = process.platform === 'win32',
): (entryPath: string) => boolean {
  const matchers = patterns.flatMap((pattern) => {
    // On Windows `\` separates folders, and may also escape a bracket or brace:
    // both readings apply, so neither leaves out less than was asked for.
    const readings = !windows ? [pattern] : [...new Set([
      pattern.replace(/\\/g, '/'),
      pattern.replace(/\\(?![[\]{}])/g, '/'),
    ])];
    const built = readings.map(toMatcher).filter((matcher) => matcher !== null);
    // Reading it as plain text would leave out less than was asked for.
    if (built.length === 0) throw new Error(`Invalid exclude pattern '${pattern}': check its brackets and braces`);
    return built.filter((matcher) => matcher !== undefined);
  });
  return (entryPath) => matchers.some((matcher) => matcher.test(entryPath));
}

/** `undefined` for a pattern that names nothing, `null` for a malformed one. */
function toMatcher(reading: string): RegExp | null | undefined {
  // A trailing `/**` adds nothing: a matched directory already takes its subtree.
  const pattern = reading.replace(/^(\.\/|\/)+/, '').replace(/(\/\*\*)*\/*$/, '');
  if (!pattern) return undefined;
  try {
    return new RegExp(`(?:^|/)(?:${globSource(pattern)})(?=$|/)`);
  } catch {
    return null;
  }
}

function globSource(pattern: string): string {
  let source = '';
  let braces = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern.charAt(i);
    if (char === '*' && pattern.charAt(i + 1) === '*') {
      const directories = pattern.charAt(i + 2) === '/';
      source += directories ? '(?:[^/]*/)*' : '.*';
      i += directories ? 2 : 1;
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[' && pattern.indexOf(']', i + 2) !== -1) {
      const end = pattern.indexOf(']', i + 2);
      const set = pattern.slice(i + 1, end);
      // An empty set, or one that runs over a folder or another bracket, is a typo.
      if (/^(?:\]|[!^]$)/.test(set) || set.includes('/') || set.replace(/^[!^]/, '').lastIndexOf('[') > 0) {
        throw new SyntaxError('malformed bracket');
      }
      const body = pattern.slice(i + 1, end).replace(/\\/g, '\\\\').replace(/^!/, '^');
      source += `(?!/)[${body}]`;
      i = end;
    } else if (char === '[' || (char === '{' && pattern.indexOf('}', i) === -1)) {
      // Never read as text: it would leave out less than was asked for.
      throw new SyntaxError('unclosed bracket or brace');
    } else if (char === '{') {
      braces++;
      source += '(?:';
    } else if (char === '}' && braces > 0) {
      braces--;
      source += ')';
    } else if (char === ',' && braces > 0) {
      source += '|';
    } else if (char === '\\' && i + 1 < pattern.length) {
      source += escapeRegex(pattern.charAt(++i));
    } else {
      source += escapeRegex(char);
    }
  }
  if (braces > 0) throw new SyntaxError('unclosed brace');
  return source;
}

function escapeRegex(char: string): string {
  return char.replace(/[.*+?^${}()|[\]\\]/, '\\$&');
}
