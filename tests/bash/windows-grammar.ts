// Fixed seed, closed vocabulary. Only positive rows go to the witnesses.
export function windowsCases() {
  let seed = 0x22cb;
  const pick = (items: string[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[Math.floor(seed / 2 ** 32 * items.length)]!;
  };
  const names = ['alpha', 'file_2', 'src/main.ts', 'D:\\work\\index.js', 'lib@3', 'one two', 'v1.2', 'a-b', 'a,b c', 'a=b c'];
  return Array.from({ length: 48 }, (_, n) => {
    const args = [String(n), names[n % names.length]!, pick(['--check', 'two words', '/flag', 'src\\test', 'test.js']), pick(names)];
    const text = args.map(a => a.includes(' ') ? '"' + a + '"' : a).join(' ');
    const x = 'file' + n;
    const invalid = [
      'node "' + x + '""a"', 'node "' + x + '\\"', 'node ' + x + '\\', 'node ~' + x + '/',
      'C:node ' + x, 'node D:' + x, 'sal ' + x + ' Get-Date', 'node ' + x + '; git status',
      'node ' + x + '"b"', 'node "' + x + '"b', 'node "' + x + '&a"', 'node ' + x + ',b',
      'node ' + x + ' > out', 'node ' + x + ' | fixture', 'node ' + x + ' & git status', 'unknown' + x,
    ];
    return { args, text, outside: invalid[n % invalid.length]! };
  });
}
