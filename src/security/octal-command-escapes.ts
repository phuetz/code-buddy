/** Keep encoded commands blocked without mistaking simple native Windows paths for octal. */
export function hasUnsafeOctalEscape(command: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!/\\[0-7]{3}/.test(command)) return false;
  if (platform !== 'win32') return true;

  // Expansions, compound commands and embedded code retain the historical refusal.
  if (/[$`%^!;&|(){}\r\n]/.test(command)) return true;

  const words: Array<{ start: number; end: number; value: string }> = [];
  const token = /\s*("[^"]*"|'[^']*'|[^\s"']+)(?=\s|$)/y;
  let position = 0;
  while (position < command.length) {
    token.lastIndex = position;
    const match = token.exec(command);
    if (!match) {
      if (command.slice(position).trim() === '') break;
      return true; // Unclosed or concatenated quotes are deliberately not interpreted.
    }
    const raw = match[1]!;
    const value = raw.startsWith('"') || raw.startsWith("'") ? raw.slice(1, -1) : raw;
    words.push({ start: match.index, end: token.lastIndex, value });
    position = token.lastIndex;
  }

  const isDrivePath = (value: string): boolean => /^[a-z]:[\\/]/i.test(value)
    && !/[*?:"<>|]/.test(value.slice(2))
    && !Array.from(value).some(char => char.charCodeAt(0) < 32);
  const paths = words.filter(word => isDrivePath(word.value));
  // Escaped command words and non-native paths do not gain an exemption.
  if (words.some(word => word.value.includes('\\') && !isDrivePath(word.value))) return true;
  const names = words.map(word => (word.value.split(/[\\/]/).pop() || '').toLowerCase().replace(/\.exe$/, ''));
  if (names.includes('printf')
    || (names.includes('echo') && words.some(word => /^-[a-z]+$/i.test(word.value) && /e/i.test(word.value)))) return true;

  return [...command.matchAll(/\\[0-7]{3}/g)]
    .some(escape => !paths.some(word => escape.index! >= word.start && escape.index! + 4 <= word.end));
}
