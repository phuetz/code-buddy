import forms from '../config/data/command-forms.json' with { type: 'json' };

// Options without and with one literal operand, respectively.
export const launchers = new Map<string, [string[], string[]]>([
  ['env', [['-i', '--ignore-environment'], ['-u', '--unset', '-C', '--chdir']]],
  ['sudo', [['-n', '-E', '-H'], ['-u', '--user', '-g', '--group']]],
  ['command', [['-p'], []]], ['exec', [[], []]], ['nohup', [[], []]], ['time', [['-p'], []]],
]);

export function systemProgram(command: string): boolean {
  return !/[/\\]/.test(command) || /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/\\]+$/.test(command);
}

/** True for an option that gives the program another starting directory. */
export function movesDirectory(name: string, key: string): boolean {
  return /^(?:-C|--directory|--prefix)$/.test(key) || (key === '-d' && /^(?:code-)?buddy$/.test(name));
}

type Kind = 'flag' | 'value' | 'path';
type Form = {
  options: Map<string, Kind>;
  verbs?: string[];
  count?: boolean;
  verbFlags: Map<string, string>;
  verbValues: Map<string, string>;
  subcommands: Map<string, string>;
  choices: Map<string, string>;
};
const programs = new Map<string, Form>();
for (const row of forms) {
  const options = new Map<string, Kind>();
  for (const [kind, list] of [['flag', row.flags], ['value', row.values], ['path', row.paths]] as const) {
    for (const name of list?.split(' ') ?? []) options.set(name, kind);
  }
  const form = {
    verbFlags: new Map(Object.entries(row.verbFlags ?? {})),
    verbValues: new Map(Object.entries(row.verbValues ?? {})),
    options, verbs: row.verbs?.split(' '), count: row.count,
    subcommands: new Map(Object.entries(row.subcommands ?? {})),
    choices: new Map(Object.entries(row.choices ?? {})),
  };
  for (const name of row.programs.split(' ')) programs.set(name, form);
}

/** A short group ends at its first value. The remaining characters are that value. */
export function readOption(name: string, word: string, verb?: string): { kind: Kind; key?: string; attached?: string } | undefined {
  const form = programs.get(name);
  if (!form) return;
  const kindOf = (key: string) => {
    if (form.verbValues.get(key)?.split(' ').includes(verb ?? '')) return 'value';
    const verbs = form.verbFlags.get(key);
    return verbs && !verbs.split(' ').includes(verb ?? '') ? undefined : form.options.get(key);
  };
  const exact = kindOf(word);
  if (exact) return { kind: exact, key: word };
  if (form.count && /^-\d+$/.test(word)) return { kind: 'flag' };
  if (word.startsWith('--')) {
    const eq = word.indexOf('=');
    if (eq < 0) return;
    const kind = form.options.get(word.slice(0, eq));
    if (kind && kind !== 'flag') return { kind, key: word.slice(0, eq), attached: word.slice(eq + 1) };
    return;
  }
  for (let i = 1; i < word.length; i++) {
    const kind = kindOf('-' + word[i]);
    if (!kind) return;
    if (kind !== 'flag') return { kind, key: '-' + word[i], attached: word.slice(i + 1) || undefined };
  }
  return { kind: 'flag' };
}

export function knownCommand(name: string, args: string[], operands: string[] = [], paths = new Map<number, [string, string]>(),
  position: { verbIndex?: number } = {}): boolean {
  const form = programs.get(name);
  if (!form) { operands.push(...args); return false; }
  let known = true;
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (word === '--' && name === 'git' && operands.length) { operands.push(...args.slice(i + 1)); break; }
    if (word === '--' && /^(npm|pnpm|yarn)$/.test(name) && operands.length) continue;
    const flag = word.startsWith('-') && word !== '-';
    const option = flag && readOption(name, word, operands[0]);
    if (!option) {
      if (flag) known = false;
      position.verbIndex ??= i;
      operands.push(word);
      continue;
    }
    if (option.kind === 'flag') continue;
    const value = option.attached ?? args[++i];
    if (!value || value.startsWith('-')) known = false;
    if (value && option.kind === 'path') paths.set(i, [option.key!, value]);
    const choices = form.choices.get(option.key!);
    if (choices && (!value || !choices.split(' ').includes(value))) known = false;
  }
  if (!known) return false;
  const [verb, sub] = operands;
  if (form.verbs && (!verb || !form.verbs.includes(verb))) return !verb && args.length === 1 && /^(-v|--version|--help|--info)$/.test(args[0]!);
  const subcommands = form.subcommands.get(verb ?? '');
  if (subcommands && sub && !subcommands.split(' ').includes(sub)) return false;
  if (subcommands && !sub && name !== 'git' && name !== 'buddy' && name !== 'code-buddy') return false;
  if (name === 'cd') return operands.length <= 1;
  if (name === 'dir' || name === 'findstr') return operands.every(x => !x.startsWith('/') || /^\/[bsn]$/i.test(x));
  return true;
}
