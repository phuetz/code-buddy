/**
 * Ratchet guard for model settings written in the code, in `src/` and
 * `cowork/src/` (TypeScript, TSX and JavaScript). Four measures, each with its
 * own ceilings:
 *
 * - `src` and `cowork`: model identifiers in string literals;
 * - `fallbacks`: a fallback to a fixed provider (`GROK_MODEL || …`, the xAI
 *   default as a last resort, a key taken alone, a client built from a key only).
 *   An auxiliary function must use `src/providers/auxiliary-llm.ts`;
 * - `numbers`: a context window, an output limit or a price written as a number.
 *   They belong to `src/config/data/`, where the user can override them.
 *
 * Tests, documentation and the JSON data files are outside the scanned trees;
 * code in `src/config/data/` is scanned.
 *
 * The goal is zero, reached in slices. Until then a versioned per-file ceiling
 * (`scripts/no-hardcoded-models.baseline.json`) makes the count unable to grow:
 * the guard fails when a file exceeds its ceiling, when a new file appears, or
 * when a ceiling is higher than the current count (lower it with `--update`,
 * so every migration commit shows the number going down). `--update` never
 * raises a ceiling: raising one is a hand edit of the JSON, visible in review.
 * The 2026-10-30 family expansion adds 69 pre-existing occurrences to the
 * ratchet: provider identifiers, catalogue choices, examples and media names.
 * Their migration is deferred; the per-file ceilings prevent further growth.
 *
 * This is a heuristic: a new, unknown naming family needs a rule as well, and
 * identifiers that only appear inside regular expressions are not detected.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

export interface ModelLiteral {
  file: string;
  line: number;
  value: string;
}

export interface Baseline {
  total: number;
  files: Record<string, number>;
}

export interface CeilingEntry {
  file: string;
  count: number;
  ceiling: number;
}

export interface RatchetResult {
  total: number;
  ceiling: number;
  /** Files above their ceiling; a file absent from the baseline has a ceiling of 0. */
  exceeded: CeilingEntry[];
  /** Files below their ceiling (including deleted or cleaned files): the ceiling must be lowered. */
  stale: CeilingEntry[];
}

export const BASELINE_PATH = join('scripts', 'no-hardcoded-models.baseline.json');

// Families use a version, a model variant, or a size so provider names alone
// (for example "openai", "grok", "gemini") do not trigger the guard.
const MODEL_ID = /\b(?:gpt-(?:\d|oss)[\w.*:-]*|grok-(?:\d|code|beta)[\w.*:-]*|claude-(?:\d|opus|sonnet|haiku)[\w.*:-]*|gemini-\d[\w.*:-]*|(?:qwen|llama|gemma|phi|mixtral|qwq)-?\d[\w.*:-]*|(?:deepseek|mistral|devstral|codestral)-(?:[\w.*:-]+)|command-(?:r(?:-plus|\d+b)?(?:-v[\w.*:-]+|-\d[\w.*:-]*)?|a(?:-reasoning(?:-[\w.*:-]+)?|-vision(?:-\d[\w.*:-]*)?|-\d[\w.*:-]*))(?![\w-])|o[134](?:-[\w.*:-]+)?|(?:kimi-(?:k\d|latest)|minimax-(?:[hm]?\d)|glm-[\w.*:-]+|nemotron-[\w.*:-]+)[\w.*:-]*|qwen-(?:max|plus|turbo)[\w.*:-]*|moondream(?::[\w.-]+)?)(?![\w])/gi;

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];

export function findModelLiterals(file: string, source: string): ModelLiteral[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const results: ModelLiteral[] = [];
  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const offset = node.getStart(parsed) + 1;
      for (const match of node.text.matchAll(MODEL_ID)) {
        // GLSL source is embedded in JavaScript bundles. Its declared phase
        // variables (phi12, phi21, phi23) are optical math, not model IDs.
        // Only a symbol with a matching shader declaration is exempted;
        // standalone/future model IDs and other model families remain scanned.
        if (/^phi\d+$/.test(match[0])
          && new RegExp(`\\b(?:float|vec[234])\\s+${match[0]}\\s*=`).test(node.text)) continue;
        const pos = parsed.getLineAndCharacterOfPosition(offset + (match.index ?? 0));
        results.push({ file, line: pos.line + 1, value: match[0] });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return results;
}

// The default of any fixed provider, whatever its name: a function that falls back to it ignores the session.
const FIXED_DEFAULT = /^(?:MODEL_DEFAULTS\.\w+|FALLBACK_MODEL|FALLBACK_PROVIDER|clientRuntime\.models\.default|(?:fallbackData\.)?(?:offlineGrokDefault|roles\.\w+\.xai|defaults\.xai|peerChatDefaults\.grok|onboarding\.grok)|fallbackData\.(?:ollamaPluginDefault|(?:roles\.\w+|defaults|peerChatDefaults|onboarding|serverModels|roleModels)[.[][\w'\]-]+))$/;
const PROVIDER_NAMES = new Set(['grok', 'xai', 'openai', 'anthropic', 'gemini', 'google', 'chatgpt', 'ollama']);

function isFallback(node: ts.Node): node is ts.BinaryExpression {
  return ts.isBinaryExpression(node)
    && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken);
}

/** Fallbacks to a fixed provider: each one sends a user of another provider to the wrong place. */
export function findFixedProviderFallbacks(file: string, source: string): ModelLiteral[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const results: ModelLiteral[] = [];
  const add = (node: ts.Node, value: string): void => {
    results.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1, value });
  };
  const emptyValue = (node: ts.Node): boolean => ts.isStringLiteral(node) && ['', 'unknown'].includes(node.text)
    || node.kind === ts.SyntaxKind.NullKeyword || node.getText(parsed) === 'undefined';
  function visit(node: ts.Node): void {
    if (isFallback(node)) {
      let right = node.right;
      while (ts.isParenthesizedExpression(right)) right = right.expression;
      const readsGrokModel = /\bGROK_MODEL\b/.test(node.left.getText(parsed));
      if (readsGrokModel && !emptyValue(right)) add(node, 'GROK_MODEL || …');
      else if (FIXED_DEFAULT.test(right.getText(parsed)) && !isFallback(right)) add(right, right.getText(parsed));
      else if (ts.isStringLiteral(right) && PROVIDER_NAMES.has(right.text)
        && /provider/i.test(node.left.getText(parsed))) add(right, `|| '${right.text}'`);
    }
    if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'resolveActiveProviderApiKey') add(node, 'resolveActiveProviderApiKey()');
    if (ts.isNewExpression(node) && node.expression.getText(parsed) === 'CodeBuddyClient' && (node.arguments?.length ?? 0) < 3) {
      // Without an address, the key goes to GROK_BASE_URL or to xAI.
      add(node, 'new CodeBuddyClient without an address');
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return results;
}

/** Names whose number is a setting of a model. `maxTokens` alone is a request choice, not a capability. */
const CAPABILITY_NUMBER = /^(?:contextWindow|maxContextWindow|contextLength|context_length|maxOutputTokens|max_output_tokens|maxInputTokens|(?:default|fallback)\w*(?:ContextWindow|OutputTokens)|\w*_CONTEXT_WINDOW(?:_TOKENS)?|\w*_CONTEXT_TOKENS|(?:input|output|prompt|completion|cacheRead|cacheWrite|cachedInput)(?:Price|Cost|CostPer\w+|Per(?:1?M|1?K|Million|Thousand))\w*)$/;

function numberOf(node: ts.Expression | undefined): number | undefined {
  if (!node) return undefined;
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll('_', ''));
  if (isFallback(node)) return numberOf(node.right);
  if (ts.isConditionalExpression(node)) return numberOf(node.whenTrue) ?? numberOf(node.whenFalse);
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return numberOf(node.expression);
  return undefined;
}

/** Context windows, output limits and prices written as numbers (0 is « none », not a setting). */
export function findCapabilityNumbers(file: string, source: string): ModelLiteral[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const results: ModelLiteral[] = [];
  const check = (name: string, node: ts.Node, value: number | undefined): void => {
    if (!value || !CAPABILITY_NUMBER.test(name)) return;
    results.push({ file, line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1, value: `${name}: ${value}` });
  };
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      check(node.name.text, node, numberOf(node.initializer));
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      check(node.name.text, node, numberOf(node.initializer));
    } else if (isFallback(node) && ts.isNumericLiteral(node.right)) {
      // `cfg.contextWindow ?? 32768` outside a property of the same name.
      const left = node.left;
      const owner = node.parent;
      const counted = (ts.isPropertyAssignment(owner) || ts.isVariableDeclaration(owner)) && CAPABILITY_NUMBER.test(owner.name.getText(parsed));
      if (ts.isPropertyAccessExpression(left) && !counted) check(left.name.text, node, numberOf(node.right));
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return results;
}

/** Source files below `<root>/<tree>`, as sorted POSIX paths relative to `root`. */
export function listSourceFiles(root: string, tree = 'src'): string[] {
  function walk(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return walk(path);
      return entry.isFile() && SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)) ? [path] : [];
    });
  }
  return walk(join(root, tree)).map(path => relative(root, path).split(sep).join('/')).sort();
}

export function countByFile(findings: readonly ModelLiteral[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { file } of findings) counts[file] = (counts[file] ?? 0) + 1;
  return counts;
}

function sum(counts: Record<string, number>): number {
  return Object.values(counts).reduce((total, count) => total + count, 0);
}

export function compareWithBaseline(counts: Record<string, number>, baseline: Baseline): RatchetResult {
  const exceeded: CeilingEntry[] = [];
  const stale: CeilingEntry[] = [];
  const files = [...new Set([...Object.keys(counts), ...Object.keys(baseline.files)])].sort();
  for (const file of files) {
    const count = counts[file] ?? 0;
    const ceiling = baseline.files[file] ?? 0;
    if (count > ceiling) exceeded.push({ file, count, ceiling });
    else if (count < ceiling) stale.push({ file, count, ceiling });
  }
  return { total: sum(counts), ceiling: baseline.total, exceeded, stale };
}

/** Lower every ceiling to the current count. Throws instead of raising one. */
export function tightenBaseline(counts: Record<string, number>, baseline: Baseline): Baseline {
  const { exceeded } = compareWithBaseline(counts, baseline);
  if (exceeded.length) {
    throw new Error(`Plafond dépassé, --update ne monte jamais un plafond : ${exceeded.map(entry => entry.file).join(', ')}`);
  }
  const files = Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0).sort(([a], [b]) => a.localeCompare(b)));
  return { total: sum(files), files };
}

export function parseBaseline(text: string): Baseline {
  return parseCeilings(JSON.parse(text), ['src/']);
}

const TREES = ['src/', 'cowork/src/'];

/** The four measures of the file: `total`/`files` are the historical one, for `src`. */
export function parseBaselines(text: string): Record<Measure, Baseline> {
  const value = JSON.parse(text) as Record<string, unknown>;
  return {
    src: parseCeilings(value, ['src/']),
    cowork: parseCeilings(value.cowork, ['cowork/src/']),
    fallbacks: parseCeilings(value.fallbacks, TREES),
    numbers: parseCeilings(value.numbers, TREES),
  };
}

function parseCeilings(value: unknown, trees: readonly string[]): Baseline {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Plafond invalide : objet attendu');
  const { total, files } = value as { total?: unknown; files?: unknown };
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Plafond invalide : « files » attendu');
  for (const [file, count] of Object.entries(files)) {
    if (!trees.some(tree => file.startsWith(tree)) || file.includes('\\')) throw new Error(`Plafond invalide : chemin ${file}`);
    if (!Number.isSafeInteger(count) || (count as number) <= 0) throw new Error(`Plafond invalide : ${file} = ${String(count)}`);
  }
  const parsed = { total, files } as Baseline;
  if (total !== sum(parsed.files)) throw new Error(`Plafond invalide : total ${String(total)} ≠ somme ${sum(parsed.files)}`);
  return parsed;
}

export type Measure = 'src' | 'cowork' | 'fallbacks' | 'numbers';

const LABELS: Record<Measure, { name: string; advice: string }> = {
  src: { name: 'Identifiants détectés dans src', advice: 'déplacer ces identifiants vers src/config/data/ ou la résolution par rôle' },
  cowork: { name: 'Identifiants détectés dans cowork/src', advice: 'déplacer ces identifiants vers src/config/data/ (cowork/src/shared/model-data.ts les lit)' },
  fallbacks: { name: 'Replis vers un fournisseur fixe', advice: 'passer par src/providers/auxiliary-llm.ts : modèle, adresse et clé de la session, ensemble' },
  numbers: { name: 'Contextes, sorties et prix écrits en nombres', advice: 'déplacer ces nombres vers src/config/data/, où l’utilisateur peut les changer' },
};

/** What each measure finds in a source tree. */
export function measure(root: string): Record<Measure, ModelLiteral[]> {
  const read = (file: string): string => readFileSync(join(root, file), 'utf8');
  const core = listSourceFiles(root);
  const cowork = listSourceFiles(root, join('cowork', 'src')).filter(file => !/\.(?:test|spec)\./.test(file));
  const code = [...core, ...cowork].filter(file => !/\.(?:test|spec)\./.test(file)).map(file => [file, read(file)] as const);
  return {
    src: core.flatMap(file => findModelLiterals(file, read(file))),
    cowork: cowork.flatMap(file => findModelLiterals(file, read(file))),
    fallbacks: code.flatMap(([file, text]) => findFixedProviderFallbacks(file, text)),
    numbers: code.flatMap(([file, text]) => findCapabilityNumbers(file, text)),
  };
}

function main(argv: readonly string[]): void {
  const root = process.cwd();
  const baselinePath = join(root, BASELINE_PATH);
  const baselines = parseBaselines(readFileSync(baselinePath, 'utf8'));
  const found = measure(root);
  const out = (line: string) => process.stdout.write(`${line}\n`);
  const names = Object.keys(LABELS) as Measure[];

  if (argv.includes('--list')) {
    for (const name of names) for (const item of found[name]) out(`${name === 'src' ? '' : `[${name}] `}${item.file}:${item.line}: ${item.value}`);
  }

  if (argv.includes('--update')) {
    const next = Object.fromEntries(names.map(name => [name, tightenBaseline(countByFile(found[name]), baselines[name])])) as Record<Measure, Baseline>;
    const { src, ...others } = next;
    writeFileSync(baselinePath, `${JSON.stringify({ ...src, ...others }, null, 2)}\n`);
    for (const name of names) out(`${LABELS[name].name} — plafond : ${baselines[name].total} → ${next[name].total} (${Object.keys(next[name].files).length} fichiers)`);
    return;
  }

  for (const name of names) {
    const counts = countByFile(found[name]);
    const result = compareWithBaseline(counts, baselines[name]);
    for (const entry of result.exceeded) {
      out(`DÉPASSÉ ${entry.file} : ${entry.count}, plafond ${entry.ceiling}`);
      for (const item of found[name].filter(finding => finding.file === entry.file)) out(`  ${item.file}:${item.line}: ${item.value}`);
    }
    for (const entry of result.stale) out(`PLAFOND À BAISSER ${entry.file} : ${entry.count}, plafond ${entry.ceiling}`);
    out(`${LABELS[name].name} : ${result.total} (plafond ${result.ceiling}, ${Object.keys(counts).length} fichiers)`);
    if (result.exceeded.length) {
      out(`Échec : ${LABELS[name].advice}.`);
      process.exitCode = 1;
    } else if (result.stale.length) {
      out('Échec : plafond à baisser — lancer `npm run check:no-hardcoded-models -- --update` et commiter le JSON.');
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
