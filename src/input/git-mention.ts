/** The arguments which "@git log|diff|blame" accepts. Everything else is refused. */
import fs from 'node:fs';
import path from 'node:path';
import { runProjectGit } from '../security/project-tool.js';
import { canonicalViaExistingAncestor, realPathOf, relativeInsideRoot, rootForms } from '../security/protected-project-paths.js';

interface Options {
  /** The complete option, with its optional value. */
  flags: RegExp;
  /** Options with a value, which is not empty, attached or in the next word. */
  values: string[];
  /** For the message. */
  names: string;
}

/**
 * Options which only choose what is shown. Git also has options which write a
 * file (--output), read one (--contents, -O, --no-index) or start a program
 * (--ext-diff, --show-signature), and accepts abbreviations of each of them.
 */
const SHOWN = String.raw`-p|--patch|-s|--no-patch|-W|--function-context|--stat(?:=[\d,]+)?|--shortstat|--numstat|--compact-summary|--summary|--dirstat|--name-only|--name-status|--raw|-w|--ignore-all-space|-b|--ignore-space-change|--ignore-space-at-eol|--ignore-blank-lines|--word-diff(?:=(?:plain|porcelain|none))?|--minimal|--patience|--histogram|-M\d*%?|-C\d*%?|--find-renames(?:=\d+%?)?|--no-renames|--no-color|--abbrev(?:=\d+)?|--full-index|-R|--pickaxe-regex`;
const SHOWN_VALUES = ['-S', '-G', '-U', '--unified', '--diff-filter'];
const SHOWN_NAMES = '-p, -s, -U<n>, -w, -b, -M, -C, -S, -G, --stat, --shortstat, --numstat, --summary, --name-only, --name-status, --word-diff, --diff-filter';

const OPTIONS: Record<string, Options> = {
  log: {
    flags: new RegExp(`^(?:${SHOWN}|${String.raw`-\d+|--oneline|--all|--branches|--tags|--remotes|--graph|--decorate(?:=(?:short|full|no))?|--no-decorate|--merges|--no-merges|--first-parent|--reverse|--follow|--topo-order|--date-order|--abbrev-commit|--no-abbrev-commit|-i|--regexp-ignore-case|-E|--extended-regexp|-F|--fixed-strings|--all-match|--invert-grep|--cherry-pick|--left-right`})$`),
    values: ['-n', ...SHOWN_VALUES, '--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep', '--date', '--format', '--pretty'],
    names: `${SHOWN_NAMES}, -<n>, -n, --oneline, --since, --until, --author, --grep, --skip, --all, --graph, --decorate, --merges, --no-merges, --first-parent, --reverse, --follow, --date, --format, --pretty`,
  },
  diff: {
    flags: new RegExp(`^(?:${SHOWN}|--cached|--staged|--merge-base)$`),
    values: SHOWN_VALUES,
    names: `${SHOWN_NAMES}, --cached, --staged, --merge-base`,
  },
  blame: {
    flags: /^(?:-w|-M\d*|-C\d*|-s|-e|--show-email|-l|-t|-f|--show-name|-n|--show-number|-b|--root|--first-parent|--abbrev=\d+)$/,
    values: ['-L', '--date', '--since'],
    names: '-L, -w, -M, -C, -s, -e, -l, -t, -f, -n, --date, --since, --first-parent',
  },
};

const TIMEOUT_MS = 30_000;

/** Both settings of the repository can start gpg.program. */
const LOG = ['-c', 'log.showSignature=false', '-c', 'format.pretty=medium', 'log'];

/** %G? and the others start the program of gpg.program. An unknown name can be a format of the configuration. */
function isShownFormat(value: string): boolean {
  return /^(?:oneline|short|medium|full|fuller|reference|raw)$/.test(value) ||
    ((/^t?format:/.test(value) || value.includes('%')) && !/%[-+ ]*G/.test(value));
}

/** Words of the text. Quotes keep spaces together, nothing else is special. */
function wordsOf(text: string): string[] {
  const words = text.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
  if (words.join('') !== text.replace(/"[^"]*"|'[^']*'|\s+/g, part => /^\s/.test(part) ? '' : part)) throw new Error('A quote is not closed');
  return words.map(word => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double?: string, single?: string) => double ?? single ?? ''));
}

/** Quotes can hide a word like ":(top)x", which is not a path of the project. */
function pathOfProject(root: string, word: string): string {
  if (word.startsWith(':')) throw new Error('Git path syntax is not accepted, only a path of the project: ' + word);
  return insideProject(root, word);
}

/** The path from the project, or an error. Git reads files outside the repository even after "--". */
function insideProject(root: string, word: string): string {
  const real = realPathOf(root);
  const relative = rootForms(root).map(form => relativeInsideRoot(form, path.resolve(form, word))).find(found => found !== null);
  const target = relative === undefined || relative === null ? null : canonicalViaExistingAncestor(path.join(real, relative));
  if (relative === undefined || relative === null || target === null || relativeInsideRoot(real, target) === null) {
    throw new Error('Only a path of the project is accepted: ' + word);
  }
  // "-x" could be an option, and ":(top)x" or ":/x" starts at the root of the repository.
  return /^[-:]/.test(relative) ? './' + relative : relative || '.';
}

/** True for a file, a folder or a link. A name which the system refuses is not one. */
function isEntry(root: string, word: string): boolean {
  try {
    return fs.lstatSync(path.resolve(realPathOf(root), word), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Arguments for Git, without a shell: options of the list, revisions, "--", then
 * paths of the project. Without "--", the first word which is a file or has a
 * wildcard starts the paths; for blame, the last word is the file.
 */
export function gitMentionArgs(subcommand: string, text: string, root: string): string[] {
  const accepted = Object.hasOwn(OPTIONS, subcommand) ? OPTIONS[subcommand] : undefined;
  if (!accepted) throw new Error(`Unsupported git subcommand: ${subcommand}. Allowed: ${Object.keys(OPTIONS).join(', ')}`);
  const words = wordsOf(text);
  if (words.length === 0 && subcommand === 'log') return [...LOG, '--oneline', '-20', '--'];

  const options: string[] = [];
  const revisions: string[] = [];
  const paths: string[] = [];
  const separator = words.indexOf('--');
  const end = separator < 0 ? words.length : separator;
  for (let i = 0; i < end; i++) {
    const word = words[i]!;
    if (!word.startsWith('-')) {
      // No revision is an absolute path or has the segment "..".
      const isPath = (separator < 0 && (paths.length > 0 || (/[*?[]/.test(word) && !/[:^]/.test(word)) || isEntry(root, word))) ||
        /^(?:[\\/]|[a-z]:[\\/])|(?:^|[\\/:])\.\.(?:[\\/]|$)/i.test(word);
      if (isPath) paths.push(pathOfProject(root, word));
      else revisions.push(word);
      continue;
    }
    if (accepted.flags.test(word)) {
      options.push(word);
      continue;
    }
    const long = word.startsWith('--');
    const name = long ? word.split('=', 1)[0]! : word.slice(0, 2);
    const attached = long ? (word.includes('=') ? word.slice(name.length + 1) : undefined) : word.slice(2) || undefined;
    const value = attached ?? (i + 1 < end ? words[i + 1] : undefined);
    if (!accepted.values.includes(name) || !value ||
      (/^--(?:format|pretty)$/.test(name) && !isShownFormat(value))) {
      throw new Error(`@git ${subcommand} does not accept ${word}, or it needs a value. Accepted options: ${accepted.names}`);
    }
    if (attached === undefined) i++;
    // One word, so Git cannot read the value as another option.
    options.push(name + (long ? '=' : '') + value);
  }
  if (separator >= 0) paths.push(...words.slice(separator + 1).map(word => pathOfProject(root, word)));

  if (subcommand === 'blame') {
    if (paths.length === 0 && separator < 0 && revisions.length > 0) paths.push(pathOfProject(root, revisions.pop()!));
    if (paths.length === 0) throw new Error('@git blame requires a file path argument, e.g. @git blame src/index.ts');
    options.unshift('--no-textconv');
  }
  return [...(subcommand === 'log' ? LOG : [subcommand]), ...options, ...revisions, '--', ...paths];
}

/** The text of Git for a mention, or an error. */
export async function readGitMention(subcommand: string, text: string, root: string): Promise<string> {
  const { status, stdout, stderr, error } = await runProjectGit(root, gitMentionArgs(subcommand, text, root), { timeout: TIMEOUT_MS });
  if (status !== 0) throw new Error(`Git ${subcommand} failed: ${error ?? (stderr.trim() || 'exit code ' + status)}`);
  return stdout || stderr;
}
