/**
 * Ratchet guard for model identifiers written in source strings.
 *
 * Detects known model identifier families in the string literals of `src/`
 * (TypeScript, TSX and JavaScript). Tests, documentation and the JSON data
 * files are outside the scanned tree; code in `src/config/data/` is scanned.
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
const MODEL_ID = /\b(?:gpt-(?:\d|oss)[\w.*:-]*|grok-(?:\d|code|beta)[\w.*:-]*|claude-(?:\d|opus|sonnet|haiku)[\w.*:-]*|gemini-\d[\w.*:-]*|(?:qwen|llama|gemma|phi|mixtral)\d[\w.*:-]*|(?:deepseek|mistral|devstral)-(?:[\w.*:-]+)|command-(?:r(?:-plus|\d+b)?(?:-v[\w.*:-]+|-\d[\w.*:-]*)?|a(?:-reasoning(?:-[\w.*:-]+)?|-vision(?:-\d[\w.*:-]*)?|-\d[\w.*:-]*))(?![\w-])|o[134](?:-[\w.*:-]+)?|(?:kimi-(?:k\d|latest)|minimax-(?:[hm]?\d)|glm-[\w.*:-]+|nemotron-[\w.*:-]+)[\w.*:-]*|qwen-(?:max|plus|turbo)[\w.*:-]*|moondream(?::[\w.-]+)?)(?![\w])/gi;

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

/** Source files below `<root>/src`, as sorted POSIX paths relative to `root`. */
export function listSourceFiles(root: string): string[] {
  function walk(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return walk(path);
      return entry.isFile() && SOURCE_EXTENSIONS.some(extension => path.endsWith(extension)) ? [path] : [];
    });
  }
  return walk(join(root, 'src')).map(path => relative(root, path).split(sep).join('/')).sort();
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
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Plafond invalide : objet attendu');
  const { total, files } = value as { total?: unknown; files?: unknown };
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Plafond invalide : « files » attendu');
  for (const [file, count] of Object.entries(files)) {
    if (!file.startsWith('src/') || file.includes('\\')) throw new Error(`Plafond invalide : chemin ${file}`);
    if (!Number.isSafeInteger(count) || (count as number) <= 0) throw new Error(`Plafond invalide : ${file} = ${String(count)}`);
  }
  const parsed = { total, files } as Baseline;
  if (total !== sum(parsed.files)) throw new Error(`Plafond invalide : total ${String(total)} ≠ somme ${sum(parsed.files)}`);
  return parsed;
}

function formatBaseline(baseline: Baseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

function main(argv: readonly string[]): void {
  const root = process.cwd();
  const findings = listSourceFiles(root).flatMap(file => findModelLiterals(file, readFileSync(join(root, file), 'utf8')));
  const counts = countByFile(findings);
  const baselinePath = join(root, BASELINE_PATH);
  const baseline = parseBaseline(readFileSync(baselinePath, 'utf8'));
  const out = (line: string) => process.stdout.write(`${line}\n`);

  if (argv.includes('--list')) for (const item of findings) out(`${item.file}:${item.line}: ${item.value}`);

  if (argv.includes('--update')) {
    const next = tightenBaseline(counts, baseline);
    writeFileSync(baselinePath, formatBaseline(next));
    out(`Plafond : ${baseline.total} → ${next.total} (${Object.keys(next.files).length} fichiers)`);
    return;
  }

  const result = compareWithBaseline(counts, baseline);
  for (const entry of result.exceeded) {
    out(`DÉPASSÉ ${entry.file} : ${entry.count} identifiant(s), plafond ${entry.ceiling}`);
    for (const item of findings.filter(finding => finding.file === entry.file)) out(`  ${item.file}:${item.line}: ${item.value}`);
  }
  for (const entry of result.stale) {
    out(`PLAFOND À BAISSER ${entry.file} : ${entry.count} identifiant(s), plafond ${entry.ceiling}`);
  }
  out(`Identifiants détectés : ${result.total} (plafond ${result.ceiling}, ${Object.keys(counts).length} fichiers)`);
  if (result.exceeded.length) {
    out('Échec : déplacer ces identifiants vers src/config/data/ ou la résolution par rôle.');
    process.exitCode = 1;
  } else if (result.stale.length) {
    out('Échec : plafond à baisser — lancer `npm run check:no-hardcoded-models -- --update` et commiter le JSON.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
