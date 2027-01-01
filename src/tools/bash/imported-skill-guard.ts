/**
 * Garde d'exécution des scripts de skills importés.
 *
 * Un skill importé peut embarquer des scripts. Ils sont copiés inertes (bit
 * exécutable retiré, `scriptsUnverified` dans le frontmatter). Quand une
 * commande bash en lance un (chemin du script, ou interpréteur + chemin, sous
 * le dossier d'un skill `imported-*`), la décision passe par
 * `ConfirmationService` avec `forcePrompt` : ni YOLO, ni `dontAsk`, ni
 * `bypassPermissions`, ni CODEBUDDY_AUTO_CONFIRM, ni accord de session ne
 * l'approuvent ; sans humain (headless) la réponse est un refus. Seul un script
 * de la liste blanche (source + chemin + sha256 du fichier COURANT, recalculé
 * ici à chaque exécution) passe sans confirmation.
 *
 * Deux décisions distinctes : épingler les fichiers résolus, puis exiger une
 * confirmation pour tout programme hors du sous-ensemble inerte tant qu'un
 * script importé reste non autorisé. Pour execute_code hors bac, tout appel
 * exige cet accord, documents compris. Une confirmation de programme opaque
 * ne garantit pas les octets lus dynamiquement. Seul le bac masque ces accès.
 *
 * @module tools/bash/imported-skill-guard
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import * as yaml from 'yaml';
import { ConfirmationService } from '../../utils/confirmation-service.js';
import { restrictionPath } from '../../security/path-comparison.js';
import { realPathOf, relativeInsideRoot } from '../../security/protected-project-paths.js';
import { classifySecretPath } from '../../security/secret-files.js';
import {
  importedSkillRoots,
  classifyFile,
  findExecutablePayloads,
  loadExecAllowlist,
  sha256File,
  type ExecAllowlistEntry,
} from '../../security/skill-executable-gate.js';

const IMPORTED_PREFIX = 'imported-';

/** Commandes qui, lancées depuis un dossier de skill, ne peuvent pas exécuter son contenu. */
const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh']);
const LAUNCHER_FREE = new Set(['git', 'rm', 'mv', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown', 'ln', 'sleep', 'date', 'which', 'whoami', 'id', 'uname']);

/** Commandes qui ne font que lire ou se déplacer : citer un script ne le lance pas. */
const READ_ONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more', 'ls', 'tree', 'wc', 'stat', 'file', 'grep', 'egrep', 'fgrep', 'rg',
  'sha256sum', 'sha1sum', 'md5sum', 'diff', 'cmp', 'nl', 'cd', 'pushd', 'popd', 'echo', 'printf', 'pwd',
  'true', 'false', 'read', 'du', 'realpath', 'basename', 'dirname', 'readlink',
]);

/** Interpréteurs et leurs options « code en ligne ». */
const INLINE_FLAGS: Record<string, RegExp> = {
  bash: /^-\w*c/, sh: /^-\w*c/, zsh: /^-\w*c/, dash: /^-\w*c/, ksh: /^-\w*c/, fish: /^-\w*c/,
  python: /^-\w*?c/, python3: /^-\w*?c/,
  node: /^(?:-\w*?[ep]|--(?:eval|print)(?:=|$))/, nodejs: /^(?:-\w*?[ep]|--eval(?:=|$))/,
  bun: /^(?:-\w*?e|--eval(?:=|$))/, deno: /^eval$/, perl: /^-\w*?[eE]/, ruby: /^-\w*?e/,
  php: /^-\w*?r/, lua: /^-\w*?e/,
};

export interface ImportedScriptHit {
  /** Chemin absolu du script. */
  file: string;
  skillDir: string;
  /** Empreinte épinglée au moment de la décision ('' pour un lancement en ligne ou un fichier illisible). */
  sha256: string;
  allowed: boolean;
  /** Avertissements de l'analyse par motifs enregistrés à l'import (affichés dans la confirmation). */
  warnings: string[];
  /** `-c` / `-e` lancé depuis le dossier du skill : pas de fichier à épingler. */
  inline?: boolean;
  /** `find -exec`, `xargs`, `parallel`, `make` lancés sur un dossier qui contient ou recouvre un skill à scripts non autorisés. */
  covering?: string;
  /** Written in the command, not only found in the folder of its skill. */
  named?: boolean;
}

export { importedSkillRoots };

function skillDirOf(candidate: string, roots: string[]): string | null {
  for (const root of roots) {
    const rel = restrictionPath(candidate).relativeTo(root);
    if (!rel) continue;
    const first = rel.split('/')[0]!;
    if (restrictionPath(first).key.startsWith(IMPORTED_PREFIX)) return path.join(root, first);
  }
  return null;
}

/** Same, through links too, then through the full name of a Windows short path (RUNNER~1). */
function skillHolding(file: string, roots: string[]): string | null {
  return skillDirOf(file, roots) ?? skillDirOf(realOrSame(file), roots);
}

interface SkillScriptManifest {
  source: string;
  /** `scriptsUnverified: true` : le skill embarquait des scripts non vérifiés (information). */
  unverified: boolean;
  /** chemin relatif au skill installé -> chemin relatif au dossier source. */
  scripts: Map<string, string>;
  warnings: Map<string, string[]>;
}

function readManifest(skillDir: string): SkillScriptManifest {
  const empty: SkillScriptManifest = { source: '', unverified: false, scripts: new Map(), warnings: new Map() };
  try {
    const raw = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8');
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return empty;
    const fm = (yaml.parse(m[1]!) ?? {}) as Record<string, unknown>;
    const scripts = new Map<string, string>();
    const warnings = new Map<string, string[]>();
    if (Array.isArray(fm.scripts)) {
      for (const s of fm.scripts) {
        const e = s as Record<string, unknown>;
        if (typeof e?.path === 'string' && typeof e.sourcePath === 'string') {
          scripts.set(e.path, e.sourcePath);
          if (Array.isArray(e.warnings)) warnings.set(e.path, e.warnings.filter((w): w is string => typeof w === 'string'));
        }
      }
    }
    return { source: typeof fm.source === 'string' ? fm.source : '', unverified: fm.scriptsUnverified === true || scripts.size > 0, scripts, warnings };
  } catch {
    return empty;
  }
}

function expandToken(token: string): string | null {
  let t = token;
  const home = os.homedir();
  if (t === '~' || t.startsWith('~/')) t = home + t.slice(1);
  t = t.replace(/^\$\{HOME\}/, home).replace(/^\$HOME/, home);
  // Une autre substitution ne se résout pas statiquement.
  if (/\$|\{/.test(t)) return null;
  return t;
}

interface TsNode { type: string; text: string; childCount: number; child(i: number): TsNode | null; hasError?: boolean }
type TsParser = { setLanguage(l: unknown): void; parse(s: string): { rootNode: TsNode & { hasError: boolean } } };
let tsParser: TsParser | null | undefined;

/** The real shell grammar (tree-sitter-bash, a regular dependency), loaded synchronously. */
function shellParser(): TsParser {
  if (tsParser === undefined) {
    try {
      const req = createRequire(import.meta.url);
      const Parser = req('tree-sitter') as new () => TsParser;
      const parser = new Parser();
      parser.setLanguage(req('tree-sitter-bash'));
      tsParser = parser;
    } catch {
      tsParser = null;
    }
  }
  if (!tsParser) throw new Error('shell grammar unavailable');
  return tsParser;
}

/** Text a command receives on its standard input (here-document, here-string, left side of a pipe), per segment. */
const stdinOf = new WeakMap<string[], string[]>();

/**
 * A negative path search proves nothing about an arbitrary program. Only exempt a
 * small language of complete, non-launching statements. Check the original tree:
 * flattening loses redirects, assignments, empty words and wrapper boundaries.
 * Unrecognised syntax (including any extra option or operand) requires review.
 */
function inertProgram(text: string): boolean {
  return /^print\([0-9]+(?:[+*/-][0-9]+)*\)$/.test(text.trim());
}

function inertShell(root: TsNode): boolean {
  const numeric = new Set<string>();
  const simple = (text: string): boolean => {
    const words = text.split(/[ \t]+/);
    const name = words.shift();
    const literal = (word: string) => /^[\w./:@%+=,-]+$/.test(word);
    if (name === 'echo') return words.every(w => literal(w) || /^\$\w+$/.test(w));
    if (name === 'ls') return words.every(w => /^[\w./:@*,-]+$/.test(w) || /^(["'])[\w./:@,-]+\1$/.test(w));
    if (name === 'cat' || name === 'wc' || name === 'pwd' || name === 'true' || name === 'false') {
      return words.every(literal);
    }
    if (name === 'printf') return words.every(w => literal(w) || /^"[%\w ]+"$/.test(w));
    if (name === 'find') {
      return /^find [\w./-]+ -name (?:[\w.-]+|'[\w.*-]+') (?:-print|-exec echo \{\} \+)$/.test(text);
    }
    if (/^(?:env -u \w+|nice -n \d+|stdbuf -o [L0]|timeout \d+|flock -n [\w./-]+|command|xargs) echo(?: [\w./-]+)*$/.test(text)) return true;
    const python = /^python3? -c (["'])([^"'\n]*)\1$/.exec(text);
    if (python) return inertProgram(python[2]!);
    const nested = /^(?:(?:ba)?sh -c|eval) (["'])([^"'\n]*)\1$/.exec(text);
    if (!nested) return false;
    const body = nested[2]!;
    if (body.includes('$')) return body.startsWith('echo $') && numeric.has(body.slice(6));
    return simple(body);
  };
  const visit = (node: TsNode): boolean => {
    switch (node.type) {
      case 'program':
      case 'pipeline':
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (!child || (node.type === 'pipeline' && child.type === 'variable_assignment') || !visit(child)) return false;
        }
        return true;
      case '|':
      case ';':
      case 'comment':
        return true;
      case 'variable_assignment': {
        const assignment = /^([A-Za-z])=(\d+|\/[\w./-]*)$/.exec(node.text);
        if (!assignment) return false;
        if (/^\d+$/.test(assignment[2]!)) numeric.add(assignment[1]!);
        else numeric.delete(assignment[1]!);
        return true;
      }
      case 'command':
        return simple(node.text);
      case 'for_statement':
        return /^for (\w+) in (?:[\w.-]+ )*[\w.-]+; do echo \$\1; done$/.test(node.text);
      case 'redirected_statement': {
        const here = /^(cat|bash|sh) <<(\w+)\n([^\n$`\\]*)\n\2$/.exec(node.text);
        return !!here && (here[1] === 'cat' || simple(here[3]!));
      }
      default:
        return false;
    }
  };
  return visit(root);
}

/**
 * Simple commands of a shell text, one word list each, from the real parser (sub-shells,
 * `\(`…`\)`, line continuations, quotes, `$( )`, pipes, redirections). Output redirection
 * targets are dropped, input redirection files are kept with the command. A text the parser
 * cannot read throws: the caller treats that as "ask" (closed).
 */
function parseShellSegments(root: TsNode): string[][] {
  if (root.hasError) throw new Error('shell text could not be parsed');
  const out: string[][] = [];
  // Text of a shell word as the shell would hand it over (quotes and escapes resolved), so `bash -c "…"` can be re-parsed.
  const wordText = (n: TsNode): string => {
    switch (n.type) {
      case 'string': return n.text.replace(/^"|"$/g, '').replace(/\\(["\\$`])/g, '$1');
      case 'raw_string': return n.text.replace(/^'|'$/g, '');
      case 'command_name':
      case 'concatenation': {
        let t = '';
        for (let i = 0; i < n.childCount; i++) { const c = n.child(i); if (c) t += wordText(c); }
        return t;
      }
      case 'word': return n.text.replace(/\\(.)/gs, '$1');
      default: return n.text;
    }
  };
  const clean = (t: string): string => t.replace(/["'\\]/g, '');
  const heredocTexts = (n: TsNode): string[] => {
    const texts: string[] = [];
    for (let i = 0; i < n.childCount; i++) {
      const c = n.child(i);
      if (c?.type !== 'heredoc_redirect') continue;
      for (let j = 0; j < c.childCount; j++) {
        const d = c.child(j);
        if (d?.type === 'heredoc_body') texts.push(d.text);
      }
    }
    return texts;
  };
  const walk = (n: TsNode, inputFiles: string[], stdin: string[] = []): void => {
    if (n.type === 'pipeline') {
      // What a command writes is what the next one reads: its words are the next one's standard input.
      let prev: string[] = [];
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (!c || c.type === '|' || c.type === '|&') continue;
        const before = out.length;
        walk(c, inputFiles, [...stdin, ...prev]);
        for (const seg of out.slice(before)) prev = [...prev, ...seg.slice(1)];
      }
      return;
    }
    if (n.type === 'redirected_statement') {
      const inputs: string[] = [];
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (c?.type === 'file_redirect' && c.text.trimStart().startsWith('<')) {
          for (let j = 0; j < c.childCount; j++) {
            const d = c.child(j);
            if (d && d.type !== '<' && d.type !== 'file_descriptor') inputs.push(wordText(d));
          }
        }
      }
      const here = heredocTexts(n);
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (c && c.type !== 'file_redirect' && c.type !== 'heredoc_redirect') walk(c, [...inputFiles, ...inputs], [...stdin, ...here]);
        // tree-sitter nests what follows the here-document delimiter (`cat <<'EOF' | env bash`, `| tr a b | sh && …`) INSIDE
        // heredoc_redirect: those commands read what the producer wrote, i.e. the here-document body.
        if (c?.type === 'heredoc_redirect') {
          for (let j = 0; j < c.childCount; j++) {
            const d = c.child(j);
            if (d && !['<<', '<<-', 'heredoc_start', 'heredoc_body', 'heredoc_end'].includes(d.type)) {
              walk(d, [...inputFiles, ...inputs], [...stdin, ...here]);
            }
          }
        }
      }
      return;
    }
    if (n.type === 'variable_assignment') {
      out.push([clean(n.text)]);
      return;
    }
    if (n.type === 'for_statement') {
      // `for f in "<path>"; do bash "$f"; done` : the literals of the list are paths in play.
      const values: string[] = [];
      let afterIn = false;
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (!c) continue;
        if (c.type === 'in') { afterIn = true; continue; }
        if (c.type === 'do_group' || c.type === ';') break;
        if (afterIn) values.push(wordText(c));
      }
      if (values.length > 0) out.push(['for', ...values]);
    }
    if (n.type === 'command') {
      const words: string[] = [];
      const own: string[] = [];
      for (let i = 0; i < n.childCount; i++) {
        const c = n.child(i);
        if (c?.type === 'herestring_redirect') {
          const last = c.childCount > 0 ? c.child(c.childCount - 1) : null;
          if (last && last.type !== '<<<') own.push(wordText(last));
          continue;
        }
        if (!c || c.type === 'file_redirect' || c.type === 'heredoc_redirect') continue;
        if (c.type === 'command_substitution' || c.type === 'process_substitution') continue;
        words.push(wordText(c));
      }
      const seg = [...words, ...inputFiles].filter(Boolean);
      const texts = [...stdin, ...own];
      if (texts.length > 0) stdinOf.set(seg, texts);
      out.push(seg);
    }
    for (let i = 0; i < n.childCount; i++) {
      const c = n.child(i);
      if (c) walk(c, n.type === 'command' ? [] : inputFiles, n.type === 'command' ? [] : stdin);
    }
  };
  walk(root, []);
  return out.filter(words => words.length > 0);
}

/**
 * Enveloppes qui lancent leur argument, avec leurs options À ARGUMENT (`env -u X`, `nice -n +5`,
 * `stdbuf -o L`, `timeout -s KILL 5`…) et le nombre d'arguments positionnels avant la commande
 * (`timeout <durée>`, `flock <fichier>`, `taskset <masque>`, `chrt <priorité>`).
 */
const WRAPPERS: Record<string, { optArgs: string[]; positionals: number }> = {
  env: { optArgs: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], positionals: 0 },
  command: { optArgs: [], positionals: 0 },
  exec: { optArgs: ['-a'], positionals: 0 },
  builtin: { optArgs: [], positionals: 0 },
  time: { optArgs: ['-f', '--format', '-o', '--output'], positionals: 0 },
  nohup: { optArgs: [], positionals: 0 },
  nice: { optArgs: ['-n', '--adjustment'], positionals: 0 },
  ionice: { optArgs: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'], positionals: 0 },
  stdbuf: { optArgs: ['-i', '-o', '-e', '--input', '--output', '--error'], positionals: 0 },
  timeout: { optArgs: ['-s', '--signal', '-k', '--kill-after'], positionals: 1 },
  flock: { optArgs: ['-w', '-E', '--timeout', '--wait', '--conflict-exit-code'], positionals: 1 },
  busybox: { optArgs: [], positionals: 0 },
  sudo: { optArgs: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-R'], positionals: 0 },
  doas: { optArgs: ['-u', '-C'], positionals: 0 },
  setsid: { optArgs: [], positionals: 0 },
  chrt: { optArgs: [], positionals: 1 },
  taskset: { optArgs: ['-c', '--cpu-list'], positionals: 0 },
  unbuffer: { optArgs: [], positionals: 0 },
  strace: { optArgs: ['-o', '-e', '-p', '-s', '-u', '-E'], positionals: 0 },
  ltrace: { optArgs: ['-o', '-e', '-p', '-s', '-u'], positionals: 0 },
};

interface CommandPosition {
  /** Index of the word that is really run (past assignments and wrappers). */
  index: number;
  splitStrings: string[];
  directories: string[];
}

function commandPosition(seg: string[]): CommandPosition {
  let i = 0;
  const splitStrings: string[] = [];
  const directories: string[] = [];
  for (;;) {
    while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i]!)) i++;
    if (i >= seg.length) return { index: Math.max(0, seg.length - 1), splitStrings, directories };
    const name = path.basename(seg[i]!);
    const wrapper = WRAPPERS[name];
    if (!wrapper) return { index: i, splitStrings, directories };
    i++;
    let positionals = wrapper.positionals;
    let usedCpuList = false;
    while (i < seg.length) {
      const w = seg[i]!;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
      if (w === '--') { i++; break; }
      if (w.startsWith('-') && w.length > 1) {
        const option = name === 'env' && /^(?:-[iv0]*([CS])|--(chdir|split-string)(?:=|$))/.exec(w);
        if (option) {
          const value = w.slice(option[0].length) || seg[++i];
          if (value && (option[1] === 'C' || option[2] === 'chdir')) directories.push(value);
          else if (value) {
            // env inserts the split words before the remaining argv. Keep each
            // trailing argument intact when parsing the resulting invocation.
            const tail = seg.slice(i + 1).map(arg => "'" + arg.replaceAll("'", "'\\''") + "'");
            splitStrings.push([value, ...tail].join(' '));
          }
          i++;
        } else if (wrapper.optArgs.includes(w)) {
          if (name === 'taskset' && (w === '-c' || w === '--cpu-list')) usedCpuList = true;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      // `nice -n +5` consumed above; a bare `+5` / duration / mask is positional.
      if (/^[-+]?\d+(?:\.\d+)?[smhd]?$/.test(w) && name !== 'nohup') { i++; if (positionals > 0) positionals--; continue; }
      if (positionals > 0 && !(name === 'taskset' && usedCpuList)) { positionals--; i++; continue; }
      break;
    }
    if (name === 'taskset' && !usedCpuList && i < seg.length && /^(?:0x)?[0-9a-fA-F]+$/.test(seg[i]!)) i++;
  }
}

/** Même sens que l'ancien index, pour les appelants qui n'ont besoin que de la position. */
function commandIndex(seg: string[]): number {
  return commandPosition(seg).index;
}

/** `{a,b}` brace expansion, bounded. */
function expandBraces(word: string, limit = 64): string[] {
  const m = word.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s);
  if (!m) return [word];
  const out: string[] = [];
  for (const alt of m[2]!.split(',')) {
    for (const e of expandBraces(`${m[1]}${alt}${m[3]}`, limit)) {
      out.push(e);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

const POSIX_CLASSES: Record<string, string> = {
  alpha: 'a-zA-Z', digit: '0-9', alnum: 'a-zA-Z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t',
  punct: '!-\\/:-@\\[-`{-~', xdigit: '0-9A-Fa-f', word: '\\w', cntrl: '\\x00-\\x1f', print: ' -~', graph: '!-~',
};

/** One glob path segment (`*`, `?`, `[..]` with POSIX classes and `!`/`^` negation) as a RegExp. */
function globSegmentToRegExp(part: string): RegExp {
  let re = '^';
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!;
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (ch === '[') {
      let j = i + 1;
      let cls = '';
      if (part[j] === '!' || part[j] === '^') { cls += '^'; j++; }
      if (part[j] === ']') { cls += '\\]'; j++; }
      let closed = false;
      for (; j < part.length; j++) {
        if (part[j] === '[' && part[j + 1] === ':') {
          const end = part.indexOf(':]', j + 2);
          if (end > 0) { cls += POSIX_CLASSES[part.slice(j + 2, end)] ?? ''; j = end + 1; continue; }
        }
        if (part[j] === ']') { closed = true; break; }
        cls += part[j] === '\\' || part[j] === '^' && cls.length > 0 ? `\\${part[j]}` : part[j];
      }
      if (!closed) { re += '\\['; continue; }
      re += `[${cls}]`;
      i = j;
    } else re += ch.replace(/[.+^${}()|\\\]/]/g, '\\$&');
  }
  return new RegExp(`${re}$`);
}

/** Minimal glob over the real file system, bounded. */
function globMatches(pattern: string, limit = 200): string[] {
  const parts = pattern.split('/');
  let current: string[] = [pattern.startsWith('/') ? '/' : ''];
  for (let k = pattern.startsWith('/') ? 1 : 0; k < parts.length; k++) {
    const part = parts[k]!;
    const next: string[] = [];
    for (const base of current) {
      if (!/[*?[]/.test(part)) {
        next.push(base === '' ? part : path.join(base, part));
        continue;
      }
      let re: RegExp;
      try {
        re = globSegmentToRegExp(part);
      } catch {
        continue;
      }
      let names: string[] = [];
      try {
        names = fs.readdirSync(base === '' ? '.' : base);
      } catch { /* absent dir: no match */ }
      for (const name of names) {
        if (re.test(name) && (!name.startsWith('.') || part.startsWith('.'))) next.push(base === '' ? name : path.join(base, name));
        if (next.length >= limit) break;
      }
    }
    current = next.slice(0, limit);
  }
  return current;
}

function candidatesOf(word: string): string[] {
  const out = [word];
  const eq = word.indexOf('=');
  if (eq > 0) out.push(word.slice(eq + 1));
  return out;
}

function resolveCandidate(raw: string, bases: string[]): string[] {
  const out: string[] = [];
  for (const braced of expandBraces(raw)) {
    const expanded = expandToken(braced);
    if (expanded === null || expanded === '') continue;
    const abs = path.isAbsolute(expanded) ? [expanded] : bases.map(b => path.resolve(b, expanded));
    for (const a of abs) {
      if (/[*?[]/.test(a)) {
        out.push(...globMatches(a));
        // What the matcher cannot be sure about (`**`, odd classes): the directory before the first wildcard is in play too.
        const cut = a.search(/[*?[]/);
        out.push(path.resolve(a.slice(0, Math.max(0, a.lastIndexOf('/', cut)) + 1) || '.'));
      }
      else out.push(path.resolve(a));
    }
  }
  return out;
}

function realOrSame(p: string): string {
  try {
    return realPathOf(p);
  } catch {
    return p;
  }
}

/** Premiers mots qui lancent du code (interpréteurs, constructeurs, enveloppes). */
const LAUNCHERS = new Set([
  'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'ash', 'python', 'node', 'nodejs', 'deno', 'bun', 'perl', 'ruby',
  'php', 'lua', 'tclsh', 'wish', 'make', 'gmake', 'just', 'awk', 'gawk', 'mawk', 'sed', 'env', 'xargs', 'parallel', 'source',
  '.', 'exec', 'eval', 'nohup', 'timeout', 'nice', 'ionice', 'stdbuf', 'setsid', 'script', 'watch', 'find', 'sudo', 'doas',
  'su', 'sg', 'chroot', 'unshare', 'bwrap', 'firejail', 'docker', 'podman', 'npm', 'npx', 'yarn', 'pnpm', 'java', 'Rscript',
  'julia', 'tsx', 'ts-node', 'pwsh', 'powershell', 'osascript', 'expect', 'busybox', 'command', 'builtin', 'time', 'strace',
  'cargo', 'go', 'gcc', 'cc', 'tcl', 'groovy', 'ld.so',
]);

function launcherName(word: string): string {
  const base = path.basename(word);
  const stripped = base.replace(/\d+(?:\.\d+)*$/, '');
  return LAUNCHERS.has(base) ? base : LAUNCHERS.has(stripped) ? stripped : base;
}

/** Skills `imported-*` qui portent encore des scripts non autorisés (empreinte courante hors liste blanche). */
function skillsWithPendingScripts(roots: string[], list: readonly ExecAllowlistEntry[], includeDocuments = false): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') out.push(root);
      continue;
    }
    for (const e of entries) {
      if (!restrictionPath(e.name).key.startsWith(IMPORTED_PREFIX)) continue;
      if (e.isSymbolicLink()) { out.push(path.join(root, e.name)); continue; }
      if (!e.isDirectory()) continue;
      const dir = path.join(root, e.name);
      const key = realOrSame(dir);
      if (seen.has(key)) continue;
      seen.add(key);
      const m = readManifest(dir);
      // Reconcile the manifest with the current tree. A missing entry, a
      // changed file or an unreadable directory cannot establish permission.
      const payloads = findExecutablePayloads(dir);
      const pending = payloads.some(({ relPath, sha256 }) => {
        const sourcePath = m.scripts.get(relPath);
        return !sha256 || !sourcePath || !m.source
          || !list.some(x => x.source === m.source && x.path === sourcePath && x.sha256 === sha256);
      });
      const found = new Set(payloads.map(file => file.relPath));
      if (includeDocuments || pending || (m.unverified && !m.scripts.size) || [...m.scripts.keys()].some(rel => !found.has(rel))) out.push(dir);
    }
  }
  return out;
}

export type GuardMode = 'shell' | 'code' | 'python';

/**
 * Scripts de skills importés qu'une commande bash lance (ou semble lancer).
 * `allowlist` : liste blanche courante (relue à chaque appel par défaut).
 */
export function findImportedScriptHits(
  command: string,
  cwd: string,
  allowlist: readonly ExecAllowlistEntry[] | (() => readonly ExecAllowlistEntry[]) = () => loadExecAllowlist(),
  env: NodeJS.ProcessEnv = process.env,
  mode: GuardMode = 'shell',
  depth = 0,
  inheritedDirectories: string[] = [],
  inputs: readonly string[] = [],
  unconfined = false,
): ImportedScriptHit[] {
  if (depth > 4) throw new Error('shell nesting too deep');
  const roots = importedSkillRoots(env);
  const list = typeof allowlist === 'function' ? allowlist() : allowlist;
  const tree = mode === 'shell' ? shellParser().parse(command).rootNode : undefined;
  const segments = tree
    ? parseShellSegments(tree)
    // A program: every quoted string and every whitespace word is a path candidate, one big segment.
    : [[
        ...[...command.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])*?)\1/g)].map(m => m[2]!),
        ...command.split(/[\s()[\]{},;=]+/).map(w => w.replace(/["'`\\]/g, '')),
        'python',
      ].filter(Boolean)];
  const stdinWordsOf = (seg: string[]): string[] => (stdinOf.get(seg) ?? []).flatMap(t => t.split(/[\s"'`;|&()<>]+/).filter(Boolean));
  const words = [...segments.flat(), ...segments.flatMap(stdinWordsOf)];
  const manifests = new Map<string, SkillScriptManifest>();
  const manifestOf = (dir: string): SkillScriptManifest => {
    let m = manifests.get(dir);
    if (!m) { m = readManifest(dir); manifests.set(dir, m); }
    return m;
  };

  // Keep alternative working directories even when they are parents of a skill.
  // A change in one branch need not happen in another, or in the parent shell.
  const directories = new Set([cwd, ...inheritedDirectories]);
  const rememberDirectory = (word: string): void => {
    for (const candidate of resolveCandidate(word, [...directories])) {
      if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) continue;
      directories.add(realOrSame(candidate));
      if (directories.size > 32) throw new Error('too many working directories');
    }
  };
  if (mode === 'shell') {
    const cdPaths = new Set<string>();
    const addCdPath = (value: string): void => {
      for (const entry of value.split(path.delimiter)) if (entry) cdPaths.add(entry);
    };
    if (env.CDPATH) addCdPath(env.CDPATH);
    for (const seg of segments) {
      const position = commandPosition(seg);
      for (const word of seg) {
        if (word.startsWith('CDPATH=')) addCdPath(word.slice('CDPATH='.length).replace(/["']/g, ''));
      }
      for (const dir of position.directories) rememberDirectory(dir);
      if (['cd', 'pushd'].includes(path.basename(seg[position.index]!))) {
        const target = seg.slice(position.index + 1).find(word => !word.startsWith('-'));
        if (!target) {
          if (path.basename(seg[position.index]!) === 'cd') rememberDirectory(env.HOME || os.homedir());
        } else {
          if (!path.isAbsolute(target) && !/^\.{1,2}(?:\/|$)/.test(target)) {
            for (const dir of cdPaths) rememberDirectory(path.join(dir, target));
          }
          rememberDirectory(target);
        }
      }
    }
  } else {
    for (const match of command.matchAll(/\bchdir\s*\(\s*(["'`])([^\n]*?)\1\s*\)/g)) rememberDirectory(match[2]!);
  }

  // `cd <skill> && ./scripts/x.sh` : les mots relatifs se lisent aussi depuis chaque skill cité.
  const mentioned = new Set<string>();
  const cwdSkill = skillHolding(cwd, roots);
  if (cwdSkill) mentioned.add(cwdSkill);
  for (const w of words) {
    for (const c of candidatesOf(w)) {
      for (const r of resolveCandidate(c, [cwd])) {
        const sd = skillHolding(r, roots);
        if (sd) mentioned.add(sd);
      }
    }
  }
  // A program that merely names a skill (`imported-foo`) without a resolvable path.
  if (mode !== 'shell') {
    for (const m of command.matchAll(/imported-[A-Za-z0-9._-]+/g)) {
      for (const root of roots) {
        const dir = path.join(root, m[0]!);
        if (fs.existsSync(dir)) mentioned.add(dir);
      }
    }
  }

  // A program can join the root and a skill-relative literal at runtime.
  if (mode !== 'shell') for (const dir of mentioned) directories.add(path.dirname(dir));
  const bases = [...new Set([...directories, ...mentioned])];
  const files = new Set<string>(), named = new Set<string>();
  const inline = new Set<string>();
  const addDir = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const f of findExecutablePayloads(dir, dir).slice(0, 200)) files.add(path.join(dir, ...f.relPath.split('/')));
  };
  // Only the on-disk manifest key is a local path. The source path, source
  // label and digest in an approval remain exact, even on a folding volume.
  const scriptNames = (abs: string, dir: string) => {
    const lexical = restrictionPath(abs).relativeTo(dir);
    const real = relativeInsideRoot(realOrSame(dir), realOrSame(abs));
    const scripts = manifestOf(dir).scripts;
    const names = [lexical, real].filter((name): name is string => name !== null);
    const keys = [...scripts.keys()].filter(key => names.some(name => restrictionPath(key).key === restrictionPath(name).key));
    return { names, keys, real };
  };
  const isScriptFile = (abs: string, sd: string): boolean => {
    const { names, keys } = scriptNames(abs, sd);
    return keys.length > 0 || names.some(name => classifyFile(abs, name) !== null);
  };

  const nested: Array<{ text: string; mode: GuardMode }> = [];
  for (const seg of segments) {
    const position = commandPosition(seg);
    if (mode === 'shell') {
      for (const text of position.splitStrings) nested.push({ text, mode: 'shell' });
    }
    const firstIndex = position.index;
    const first = seg[firstIndex]!;
    const firstName = launcherName(first);
    const assignmentsOnly = seg.every(w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const readOnly = mode === 'shell' && (assignmentsOnly || READ_ONLY_COMMANDS.has(path.basename(first)));
    // A program read on standard input (`bash <<EOF`, `bash <<< "…"`, `echo "…" | sh`, `python3 <<'PY'`) is a `-c` text.
    const stdinTexts = stdinOf.get(seg) ?? [];
    if (!readOnly && mode === 'shell' && stdinTexts.length > 0) {
      const lang = SHELL_NAMES.has(firstName) ? 'shell' : (INLINE_FLAGS[firstName] || /^(?:deno|bun)$/.test(firstName)) ? 'code' : null;
      if (lang) for (const t of stdinTexts) nested.push({ text: t, mode: lang });
    }
    // The text handed to `bash -c`, `sh -c`, `eval`, `env -S`, `python -c`… is analysed again, recursively.
    if (!readOnly && mode === 'shell') {
      const rest = seg.slice(firstIndex + 1);
      const base = path.basename(first);
      if (SHELL_NAMES.has(launcherName(first))) {
        const j = rest.findIndex(w => /^-[A-Za-z]*c[A-Za-z]*$/.test(w));
        if (j >= 0) {
          let k = j + 1;
          while (k < rest.length) {
            const option = rest[k]!;
            if (option === '--') { k++; break; }
            if (!/^[-+]./.test(option)) break;
            k += /^[-+][a-zA-Z]*[oO]$/.test(option) ? 2 : 1;
          }
          const text = rest[k];
          if (text) nested.push({ text, mode: 'shell' });
        }
      } else if (base === 'eval') {
        nested.push({ text: rest.join(' '), mode: 'shell' });
      } else {
        const flag = INLINE_FLAGS[firstName];
        if (flag) for (const [j, word] of rest.entries()) {
          const prefix = flag.exec(word);
          if (!prefix) continue;
          const text = word.slice(prefix[0].length) || rest[j + 1];
          if (text) nested.push({ text, mode: 'code' });
        }
      }
    }
    // `bash -c`, `python -c`, `node -e`… started from a skill directory: no file to pin.
    if (!readOnly) {
      const flag = INLINE_FLAGS[firstName] ?? INLINE_FLAGS[path.basename(first)];
      if (mode === 'shell' && flag && seg.slice(firstIndex + 1).some(w => flag.test(w))) {
        for (const sd of mentioned) inline.add(sd);
      }
      // Any non-reading command run from inside a skill (bare `make`, `./x`, `npm run`…): its scripts are in play.
      if (mode === 'shell' && mentioned.size > 0 && !LAUNCHER_FREE.has(path.basename(first))) {
        for (const sd of mentioned) addDir(sd);
      }
    }
    for (const w of readOnly ? seg : [...seg, ...stdinWordsOf(seg)]) {
      for (const c of candidatesOf(w)) {
        for (const r of resolveCandidate(c, bases)) {
          const sd = skillHolding(r, roots);
          if (!sd) continue;
          let info: fs.Stats;
          try {
            info = fs.lstatSync(r);
          } catch {
            continue;
          }
          if (info.isDirectory()) {
            if (!readOnly) addDir(r);
          } else if (readOnly) {
            // Reading a script is not harmless: `cat run.sh > x && bash x` copies it. Documents stay readable.
            if (isScriptFile(r, sd)) { files.add(r); named.add(r); }
          } else {
            // ANY file of an imported skill handed to a non-reading command counts, whatever its
            // name or content (`python x.py`, `bash notes.txt`, `make -f data.json`, a file the
            // import-time detection did not recognise): the detection is a hint, not the barrier.
            files.add(r);
            named.add(r);
          }
        }
      }
    }
  }

  // Arguments and data variables are literal values, never shell syntax.
  for (const input of inputs) {
    for (const candidate of candidatesOf(input)) {
      if (!candidate || candidate.includes('\0')) continue;
      for (const base of bases) {
        const file = path.resolve(base, candidate);
        if (!skillHolding(file, roots)) continue;
        if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
          files.add(file);
          named.add(file);
        }
      }
    }
  }

  const hits: ImportedScriptHit[] = [];
  for (const file of files) {
    const skillDir = skillHolding(file, roots);
    if (!skillDir) continue;
    let sha = '';
    try {
      sha = sha256File(file);
    } catch { /* illisible : jamais autorisé */ }
    const manifest = manifestOf(skillDir);
    const { keys, real } = scriptNames(file, skillDir);
    const key = keys.length === 1 ? keys[0] : undefined;
    const sourcePath = key && real && key === real ? manifest.scripts.get(key) : undefined;
    const allowed = sha !== '' && sourcePath !== undefined && manifest.source !== ''
      && list.some(e => e.source === manifest.source && e.path === sourcePath && e.sha256 === sha);
    const warnings = keys.flatMap(name => manifest.warnings.get(name) ?? []);
    hits.push({ file, skillDir, sha256: sha, allowed, warnings, named: named.has(file) });
  }
  for (const skillDir of inline) {
    hits.push({ file: skillDir, skillDir, sha256: '', allowed: false, warnings: [], inline: true });
  }

  for (const n of nested) hits.push(...findImportedScriptHits(n.text, cwd, list, env, n.mode, depth + 1, [...directories], [], unconfined));

  // Generic, path-based rule (no pattern list): `find -exec/-execdir/-ok`, `xargs`, `parallel` and `make`
  // run what they are pointed at. While an imported skill still has an unauthorised script, they ask when
  // the working directory or a path argument CONTAINS or OVERLAPS a skill directory (`find . -exec bash {} +`
  // from the project that holds the skill, `make -C ..`). Approval is not content-bound for these hits.
  {
    let pendingSkills: string[] | null = null;
    const EXEC_FLAG = /^-(?:exec|execdir|ok|okdir)$/;
    const covered = (name: string, seg: string[]): void => {
      pendingSkills ??= skillsWithPendingScripts(roots, list, unconfined);
      if (pendingSkills.length === 0) return;
      const targets = new Set<string>([path.resolve(cwd)]);
      for (const w of seg) {
        for (const c of candidatesOf(w)) {
          for (const r of resolveCandidate(c, [cwd])) if (!c.startsWith('-')) targets.add(r);
        }
      }
      for (const target of targets) {
        const t = realOrSame(target);
        const overlap = pendingSkills.find((sd) => {
          const rs = realOrSame(sd);
          return restrictionPath(rs).inside(t) || restrictionPath(t).inside(rs);
        });
        if (overlap) {
          hits.push({ file: overlap, skillDir: overlap, sha256: '', allowed: false, warnings: [], covering: `${name} over ${target}` });
          return;
        }
      }
    };
    const askIfPending = (reason: string): void => {
      pendingSkills ??= skillsWithPendingScripts(roots, list, unconfined);
      if (pendingSkills.length > 0) {
        hits.push({ file: pendingSkills[0]!, skillDir: pendingSkills[0]!, sha256: '', allowed: false, warnings: [], covering: reason });
      }
    };
    // Only the original tree can prove the entire invocation inert. A parsed
    // fragment or an allowed file among other operands cannot confer that proof.
    const inert = inputs.length === 0 && (tree ? inertShell(tree) : mode === 'python' && inertProgram(command));
    if (unconfined) {
      // The script allowlist does not cover the skill's SKILL.md or other documents.
      askIfPending('host code can access imported files, including documents');
    } else if (depth === 0 && !inert) {
      askIfPending('cannot exclude access to unverified imported scripts');
    }
    if (mode === 'shell') {
      for (const seg of segments) {
        const effective = seg[commandIndex(seg)]!;
        const isAssignments = seg.every(w => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
        if (isAssignments || seg[0] === 'for' || READ_ONLY_COMMANDS.has(path.basename(effective))) continue;
        // The tool or wrapper may be anywhere in the segment (`flock -n . find …`, `systemd-run make`): look at every word.
        const names = seg.map(w => launcherName(w));
        const name = names.includes('find') && seg.some(w => EXEC_FLAG.test(w)) ? 'find'
          : (['xargs', 'parallel', 'make', 'gmake'] as const).find(n => names.includes(n));
        if (name) covered(name, seg);
        // Whatever the analyser cannot classify with certainty (a command word that is a variable, a glob or an option):
        // ask while a skill still has an unauthorised script.
        if (/[$`*?]/.test(effective) || /^[-+]/.test(effective)) askIfPending(`command word not resolvable (${effective})`);
      }
    } else {
      // A program that spells the tool and its arguments as strings (`subprocess.run(["find", root, "-exec", …])`, `os.system("make")`).
      const all = segments[0] ?? [];
      const name = all.includes('find') && all.some(w => EXEC_FLAG.test(w)) ? 'find'
        : (['xargs', 'parallel', 'make', 'gmake'] as const).find(n => all.includes(n));
      if (name) covered(name, all);
    }
  }
  return hits;
}

export interface ImportedScriptDecision {
  confirmed: boolean;
  error?: string;
  /**
   * Re-hache chaque fichier épinglé : `null` si rien n'a changé, sinon le refus.
   * À appeler juste avant le lancement (approbation liée au contenu).
   */
  verifyUnchanged(): string | null;
  /** Real paths of the scripts just approved or allowlisted: the sandbox shows nothing else of the skill. */
  files: string[];
}

/** Même garde pour un outil qui exécute du CODE (execute_code, code_exec, cellule, run_script…). */
export function confirmImportedSkillCode(
  code: string, cwd: string, language?: string, inputs: readonly string[] = [],
  unconfined = false,
): Promise<ImportedScriptDecision | null> {
  const mode = language === 'shell' || language === 'bash' || language === 'sh' ? 'shell'
    : language === 'python' ? 'python' : 'code';
  return confirmImportedSkillScripts(code, cwd, mode, inputs, unconfined);
}

/**
 * Point d'accroche unique de BashTool (exécution tamponnée, flux, argv).
 * Retourne `null` quand la commande n'engage aucun fichier de skill importé ;
 * sinon la décision (confirmation humaine forcée tant que tout n'est pas sur la
 * liste blanche) et le contrôle d'empreinte à refaire avant de lancer.
 */
export async function confirmImportedSkillScripts(
  command: string,
  cwd: string,
  mode: GuardMode = 'shell',
  inputs: readonly string[] = [],
  unconfined = false,
): Promise<ImportedScriptDecision | null> {
  let hits: ImportedScriptHit[];
  try {
    hits = findImportedScriptHits(command, cwd, undefined, process.env, mode, 0, [], inputs, unconfined);
  } catch {
    // Without a parse even a document may be a launcher operand.
    hits = [];
    try {
      const pending = skillsWithPendingScripts(importedSkillRoots(), loadExecAllowlist(), true);
      if (pending.length > 0) hits = [{ file: pending[0]!, skillDir: pending[0]!, sha256: '', allowed: false, warnings: [], covering: 'analysis failed for this command' }];
    } catch {
      return { confirmed: false, error: 'Cannot verify imported skill inventory', verifyUnchanged: () => null, files: [] };
    }
  }
  if (hits.length === 0) return null;
  const verifyUnchanged = (): string | null => {
    for (const h of hits) {
      if (h.inline || h.sha256 === '') continue;
      let now = '';
      try {
        now = sha256File(h.file);
      } catch { /* disparu ou illisible */ }
      if (now !== h.sha256) {
        return `Imported skill file changed after it was approved or allowlisted (${h.file}); command refused.`;
      }
    }
    return null;
  };
  // The prompt shows first what the command names.
  const pending = hits.filter(h => !h.allowed).sort((a, b) => Number(b.named ?? false) - Number(a.named ?? false));
  const listed = pending.slice(0, 5);
  const named = hits.some(h => h.named);
  const files = hits.flatMap(h => {
    if (h.inline || (named && !h.named) || !(h.allowed || listed.includes(h)) || h.sha256 === '' || classifySecretPath(h.file).secret) return [];
    try { return [realPathOf(h.file)]; } catch { return []; }
  });
  if (pending.length === 0) return { confirmed: true, verifyUnchanged, files };
  const shown = listed.map(h =>
    h.covering
      ? `${h.covering} (imported skill ${h.skillDir})`
      : h.inline
      ? `inline code (-c/-e) run from ${h.file}`
      : `${h.file} (sha256 ${h.sha256 || 'unreadable'})${h.warnings.length ? `\n    pattern warnings: ${h.warnings.join(' | ')}` : ''}`,
  ).join('\n  ');
  const result = await ConfirmationService.getInstance().requestConfirmation(
    {
      operation: unconfined ? 'Run code on the host with access to imported skill files'
        : 'Run a file from an imported skill with unverified scripts',
      filename: command,
      showVSCodeOpen: false,
      content:
        `Command: ${command}\nWorking directory: ${cwd}\n`
        + (inputs.length ? 'Additional arguments or environment data supplied (values hidden).\n' : '')
        + `Unverified file${pending.length > 1 ? 's' : ''} from an imported skill:\n  ${shown}\n`
        + 'Review the whole command. Only files with a displayed sha256 can be checked for changes.',
      riskLevel: 'high',
      // Fresh human decision every time: no mode, env flag or session grant approves it.
      forcePrompt: true,
      detail: { cwd },
    },
    'bash',
  );
  return result.confirmed
    ? { confirmed: true, verifyUnchanged, files }
    : { confirmed: false, error: result.feedback || 'Imported skill script not approved', verifyUnchanged, files: [] };
}
