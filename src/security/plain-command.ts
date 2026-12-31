/**
 * The closed list of shell forms simple enough to be judged without a parser:
 * plain words, side by side. No quote, escape, expansion, substitution, group,
 * function, assignment, comment, background job or output file.
 */
const PLAIN_SEGMENT = /^[ \t]*[\w./+@-]+(?:[ \t]+[\w./+@:,-]+)*[ \t]*$/;
/** They only print, and do nothing before the next command. */
const PLAIN_READERS = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'echo', 'pwd']);

/** Words of each command, or null when the text has any other form. */
export function plainSegments(command: string): string[][] | null {
  const segments = command
    .replace(/[ \t]+2>(?:&1|\/dev\/null)(?=[ \t]*(?:$|\n|;|\||&&))/g, '')
    .split(/&&|\|\||[;|\n]/)
    .filter((segment) => segment.trim());
  return segments.length > 0 && segments.every((segment) => PLAIN_SEGMENT.test(segment))
    ? segments.map((segment) => segment.trim().split(/[ \t]+/))
    : null;
}

export function isPlainReader([command = '']: readonly string[]): boolean {
  return PLAIN_READERS.has(command);
}
