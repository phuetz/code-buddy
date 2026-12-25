import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  effectsToReread, maskPrivateData, maskTrace, onlyMaskedData, pathResultProblem, proofSchemaProblems, RECIPE_ENVELOPE_KEYS,
} from './proof-rules.js';
import { checkEffects, readTrace, reportControlProblem } from './trace-reading.js';

export { promisedEffects } from './proof-rules.js';

/**
 * Import recipe for execution proofs collected outside the repository (fleet
 * lots). It is stricter than `buildCatalog`: a candidate is importable only
 * when its revision is a full SHA, its trace resolves inside the lot, and every
 * effect its summary promises can be re-read in an output of that trace. A
 * path that was not executed, whose trace states the other result or does not
 * establish the result of its run, stays unknown: neither `failed` nor
 * `passed`.
 *
 * A text trace (a stdout) holds no output the reader can tell from its input,
 * unless the report of the canonical recipe (`<trace>.recette.json`, written
 * by `scripts/catalog/recette-isolee.mjs`) vouches for its bytes: the recipe
 * then reads, and emits, the stdout wrapped with the command, its exit code and
 * the tail of its stderr (`RECIPE_ENVELOPE_KEYS`).
 *
 * An importable candidate comes with the exact manifest to put in
 * `docs/preuves/` (personal paths, long-listing owners and private names masked
 * in the summary, the excerpts and the trace), checked by the catalogue's own
 * schema and reader.
 */
export type ImportDecision = 'importable' | 'refuse' | 'inconnu';

export interface QualifiedProof {
  source: string;
  featureId: string | null;
  declaredResult: string | null;
  observedResult: 'passed' | 'failed' | 'inconnu';
  decision: ImportDecision;
  revision: string | null;
  /** Path as written in the proof. */
  declaredArtifact: string | null;
  /** Path actually read, relative to the lot root. */
  artifact: string | null;
  artifactSha256: string | null;
  /** Report of the canonical recipe that vouches for the trace (relative to the lot root), null when the trace is read as written. */
  recette: string | null;
  observed: string[];
  missing: string[];
  lane: string | null;
  /** `déclarée` when the manifest names it, `résumé` when read from the summary, `complément` when attested by the trace, null when unknown. */
  laneOrigin: 'déclarée' | 'résumé' | 'complément' | null;
  prerequisites: string | null;
  prerequisitesOrigin: 'déclarés' | 'résumé' | 'déclarés et résumé' | 'complément' | null;
  /** Excerpts of the trace (masked) that attest an applied complement, null when none applied. */
  complement: string[] | null;
  reasons: string[];
  /** Manifest to write in `docs/preuves/` for an importable candidate, null otherwise. */
  manifest: Record<string, unknown> | null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function normalized(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Real path of `relative` inside `root`, or null when absent, empty (unless `allowEmpty`), a link or outside. */
function resolvedArtifact(root: string, relative: string | null, allowEmpty = false): string | null {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return null;
  const file = path.resolve(root, relative);
  if (!existsSync(file)) return null;
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.size === 0 && !allowEmpty)) return null;
    const real = realpathSync(file);
    return real.startsWith(`${realpathSync(root)}${path.sep}`) ? real : null;
  } catch { return null; }
}

function declaredPrerequisites(record: Record<string, unknown>): string | null {
  const parts = ['prerequisites', 'prerequis', 'prérequis', 'model']
    .map((key) => record[key])
    .flatMap((value) => Array.isArray(value) ? value : [value])
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
  return parts.length ? parts.join(' ; ') : null;
}

// Most lots wrote the environment in the summary only (« Linux x64, Node 24.22.3, HOME isolé, Ollama privé CPU… »).
const ENVIRONMENT_CLUE = /(?:Linux|macOS|Windows|Node \d|HOME|Ollama|Xvfb|CPU|GPU|size_vram|serveur 127\.0\.0\.1|env -i|sans modèle|aucun vrai modèle|faux fournisseur|fournisseur scripté|fixture|clé factice|mod[eè]le (?:réellement )?servi)/iu;
const SENTENCE_END = /(?<!rév)\.\s+|\s:\s|;\s+/u;
const SUMMARY_LANES: Array<[RegExp, string]> = [
  [/\bACP\b/u, 'acp-stdio'],
  [/\bPTY\b|\bTUI\b/u, 'cli-pty-interactive'],
  [/\bMCP\b/u, 'mcp-stdio'],
  [/Cowork|Electron/u, 'cowork-gui'],
  [/\bpeer\.[a-z]/u, 'fleet-peer'],
];
// Last resort, after the CLI family: a CLI command stays a CLI lane even when it starts a server or reports an HTTP error.
const SERVER_LANE = /[Ss]erveur (?:127\.0\.0\.1|réel en boucle locale)|\/api\/|\bHTTP loopback\b|WebSocket/u;

/** Lane read from the summary, or from the feature family for a CLI command. */
function laneFromSummary(summary: string, featureId: string | null): string | null {
  const [acp, pty, ...others] = SUMMARY_LANES;
  for (const [clue, lane] of [acp!, pty!]) if (clue.test(summary)) return lane;
  // A CLI command is its own lane, whatever server or MCP word its summary mentions later.
  if (featureId?.startsWith('cli') || /^(?:Contre-vérification : )?CLI\b/u.test(summary)) return 'cli-headless';
  for (const [clue, lane] of others) if (clue.test(summary)) return lane;
  return SERVER_LANE.test(summary) ? 'http-loopback' : null;
}

/** Sentences of the summary that describe the environment (platform, HOME, model, provider, display). */
function prerequisitesFromSummary(summary: string, mask: (value: string) => string): string | null {
  const sentences = summary.split(SENTENCE_END).map(normalized).filter((sentence) => sentence.length > 0);
  const kept: string[] = [];
  for (const raw of sentences) {
    // A JSON excerpt of a result is output, not environment.
    if (/^[{[]/u.test(raw) || !ENVIRONMENT_CLUE.test(raw)) continue;
    // A personal absolute path names the operator and the machine: it is not a prerequisite and must not leave the lot.
    const sentence = mask(raw);
    kept.push(sentence.length > 240 ? `${sentence.slice(0, 239)}…` : sentence);
  }
  return kept.length ? [...new Set(kept)].join(' ; ') : null;
}

/**
 * Lane or prerequisites qualified after the fact. Each excerpt of `evidence`
 * must be found in the trace (input included: a command line shows the lane);
 * a complement only fills what neither the manifest nor its summary says.
 */
export interface Complement {
  lane?: string;
  prerequisites?: string;
  evidence: string[];
}

export interface QualifyOptions {
  /** Prefix rewrites tried after the default locations, e.g. ['docs/preuves/traces-x/', 'LIVRABLES/traces/']. */
  rewrites?: Array<[string, string]>;
  /** Name of the lot, recorded in the emitted manifest and in the name of its files. */
  lot?: string;
  /** Complements by source (path of the proof inside the lot). */
  complements?: Map<string, Complement>;
  /** Names masked as `<nom>` in what leaves the lot (operator's login, machine name). */
  privateNames?: readonly string[];
  /**
   * Identifiers the destination catalogue shows (`catalogFeatureIds()` of `status.ts`). When given, a
   * candidate filed under any other identifier is refused: the catalogue would ignore it.
   */
  featureIds?: ReadonlySet<string>;
}

const SHA = (content: Buffer | string): string => createHash('sha256').update(content).digest('hex');

/** File name, without extension, of the emitted manifest and trace: feature plus a digest of the origin. */
function emittedStem(featureId: string, origin: string): string {
  const slug = featureId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'preuve';
  return `${slug}-${SHA(origin).slice(0, 8)}`;
}

function emittedExtension(artifact: string): string {
  const extension = path.posix.extname(artifact).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(extension) ? extension : '.txt';
}

/** Suffix of the report the canonical recipe (`scripts/catalog/recette-isolee.mjs`) writes next to the stdout it records. */
const RECIPE_SUFFIX = '.recette.json';

/** What the import recipe keeps of a report of the canonical recipe. */
interface RecipeReport {
  command: string[];
  exitCode: number;
  stdoutSha256: string;
  stderrTail: string;
}

type RecipeCheck = { report: RecipeReport; problem: null } | { report: null; problem: string };

/**
 * The report of the canonical recipe for `stdout`, or why it cannot vouch for
 * it: the digest it recorded must be that of the stdout, and the command must
 * have been launched and have exited with an integer code, without signal.
 * The report proves the integrity of the stdout, not its origin: a report
 * written by hand with the right digest is read the same way.
 */
function recipeReport(content: Buffer, stdout: Buffer): RecipeCheck {
  let value: unknown;
  try { value = JSON.parse(content.toString('utf8')); } catch { return { report: null, problem: 'JSON illisible' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { report: null, problem: 'objet JSON attendu' };
  const record = value as Record<string, unknown>;
  if (typeof record.stdoutSha256 !== 'string' || record.stdoutSha256.toLowerCase() !== SHA(stdout)) {
    return { report: null, problem: 'empreinte de la sortie différente de la trace' };
  }
  if (record.error !== null) {
    return { report: null, problem: typeof record.error === 'string' ? `commande non lancée (« ${record.error} »)` : 'champ error nul attendu' };
  }
  if (record.signal !== null || typeof record.exitCode !== 'number' || !Number.isInteger(record.exitCode)) {
    return { report: null, problem: 'commande arrêtée par un signal ou sans code de sortie' };
  }
  const controlProblem = reportControlProblem(record);
  if (controlProblem) return { report: null, problem: controlProblem };
  if ((record.capture !== undefined && record.capture !== 'pipe') || record.pty === true || record.tty === true) {
    return { report: null, problem: 'le relevé doit décrire des flux capturés sans PTY' };
  }
  const command = record.command;
  if (!Array.isArray(command) || command.length === 0 || !command.every((part): part is string => typeof part === 'string')) {
    return { report: null, problem: 'commande absente' };
  }
  if (typeof record.stderrTail !== 'string') return { report: null, problem: 'fin de stderr absente' };
  return { report: { command, exitCode: record.exitCode, stdoutSha256: record.stdoutSha256.toLowerCase(), stderrTail: record.stderrTail }, problem: null };
}

/**
 * The trace read and emitted for a stdout vouched for by its report: the keys of `RECIPE_ENVELOPE_KEYS`, each text
 * masked with the private names given (the outputs without breaking the JSON they hold), or as written for `null`.
 */
function recipeEnvelope(report: RecipeReport, stdout: string, privateNames: readonly string[] | null): string {
  const argument = (value: string): string => (privateNames ? maskPrivateData(value, privateNames) : value);
  const output = (value: string): string => (privateNames ? maskTrace(value, privateNames) : value);
  const values: Record<(typeof RECIPE_ENVELOPE_KEYS)[number], unknown> = {
    command: report.command.map(argument), exitCode: report.exitCode, signal: null,
    stdoutSha256: report.stdoutSha256, capture: 'pipe', stdout: output(stdout), stderrTail: output(report.stderrTail),
  };
  return `${JSON.stringify(Object.fromEntries(RECIPE_ENVELOPE_KEYS.map((key) => [key, values[key]])), null, 2)}\n`;
}

/**
 * Locations tried for a trace, all confined to the lot: as written from the lot
 * root, as written next to the proof, then without the `docs/preuves/` prefix
 * next to the proof (lots stage the repository layout under their proof folder).
 */
function artifactCandidates(source: string, artifact: string | null, options: QualifyOptions): string[] {
  if (!artifact) return [];
  const directory = path.posix.dirname(source.split(path.sep).join('/'));
  const list = [artifact];
  if (directory !== '.') list.push(path.posix.join(directory, artifact));
  if (directory !== '.' && artifact.startsWith('docs/preuves/')) list.push(path.posix.join(directory, artifact.slice('docs/preuves/'.length)));
  for (const [from, to] of options.rewrites ?? []) {
    if (artifact.startsWith(from)) list.push(`${to}${artifact.slice(from.length)}`);
  }
  return [...new Set(list)];
}

export function qualifyProofCandidate(root: string, source: string, candidate: unknown, options: QualifyOptions = {}): QualifiedProof {
  const record = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? candidate as Record<string, unknown> : {};
  const declaredResult = text(record.result);
  const summary = text(record.summary) ?? '';
  const artifact = text(record.artifact);
  const revision = text(record.revision);
  const reasons: string[] = [];
  let located: string | null = null;
  let file: string | null = null;
  if (!(artifact && (path.isAbsolute(artifact) || artifact.split(/[\\/]/).includes('..')))) {
    for (const relative of artifactCandidates(source, artifact, options)) {
      // An empty stdout is a trace once the report of the recipe vouches for it.
      file = resolvedArtifact(root, relative)
        ?? (resolvedArtifact(root, `${relative}${RECIPE_SUFFIX}`) ? resolvedArtifact(root, relative, true) : null);
      if (file) { located = relative; break; }
    }
  }
  const raw = file ? readFileSync(file) : null;
  const recipeFile = raw !== null && located ? resolvedArtifact(root, `${located}${RECIPE_SUFFIX}`) : null;
  const recipe = raw !== null && recipeFile ? recipeReport(readFileSync(recipeFile), raw) : null;
  // What the trace says: the stdout wrapped with the report that vouches for it, or the trace as written.
  const content = raw === null ? null : recipe?.report ? recipeEnvelope(recipe.report, raw.toString('utf8'), null) : raw.toString('utf8');
  const reading = content === null ? null : readTrace(content);
  const explicit = Array.isArray(record.observed)
    ? record.observed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(normalized)
    : null;
  // The declared excerpts never hide an effect the summary quotes: both are re-read.
  const observed = effectsToReread(summary, explicit);
  const effects = reading ? checkEffects(reading, observed) : { missing: [...observed], inputOnly: [], inCapture: [], unlabeled: [] };
  const missing = effects.missing;
  const result: QualifiedProof = {
    source, featureId: text(record.featureId), declaredResult, observedResult: 'inconnu', decision: 'refuse',
    revision, declaredArtifact: artifact, artifact: located, artifactSha256: raw === null ? null : SHA(raw),
    recette: recipe?.report && located ? `${located}${RECIPE_SUFFIX}` : null,
    observed, missing, lane: null, laneOrigin: null, prerequisites: null, prerequisitesOrigin: null, complement: null, reasons, manifest: null,
  };
  const mask = (value: string): string => maskPrivateData(value, options.privateNames ?? []);
  const declaredLane = text(record.pathUsed) ?? text(record.lane) ?? text(record.voie);
  const summaryLane = declaredLane ? null : laneFromSummary(summary, result.featureId);
  result.lane = declaredLane ? mask(declaredLane) : summaryLane;
  result.laneOrigin = declaredLane ? 'déclarée' : summaryLane ? 'résumé' : null;
  // A declared model alone does not say the platform: the summary header completes it.
  const declared = declaredPrerequisites(record);
  const fromSummary = prerequisitesFromSummary(summary, mask);
  result.prerequisites = mask([declared, fromSummary].filter(Boolean).join(' ; ')) || null;
  result.prerequisitesOrigin = declared && fromSummary ? 'déclarés et résumé' : declared ? 'déclarés' : fromSummary ? 'résumé' : null;
  const complement = options.complements?.get(source);
  if (complement && (!result.lane || !result.prerequisites)) {
    const evidence = (Array.isArray(complement.evidence) ? complement.evidence : [])
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(normalized);
    // Found anywhere in the trace: absent from the output and not in the echoed input either.
    const check = reading ? checkEffects(reading, evidence) : { missing: evidence, inputOnly: [], inCapture: [], unlabeled: [] };
    const absent = check.missing.filter((item) => !check.inputOnly.includes(item));
    if (evidence.length === 0 || absent.length) {
      reasons.push(`complément non attesté par la trace : ${evidence.length ? absent.map((item) => `« ${item} »`).join(', ') : 'aucun extrait'}.`);
    } else {
      const lane = text(complement.lane);
      const prerequisites = text(complement.prerequisites);
      if (!result.lane && lane) { result.lane = mask(lane); result.laneOrigin = 'complément'; }
      if (!result.prerequisites && prerequisites) { result.prerequisites = mask(prerequisites); result.prerequisitesOrigin = 'complément'; }
      result.complement = evidence.map(mask);
    }
  }

  if (!candidate || typeof candidate !== 'object') {
    reasons.push('JSON illisible ou schéma invalide.');
    return result;
  }
  if (declaredResult !== 'passed' && declaredResult !== 'failed') {
    reasons.push(`Parcours sans exécution déclarée (${declaredResult ?? 'résultat absent'}) : témoin inconnu.`);
    result.decision = 'inconnu';
    return result;
  }
  // A report that does not vouch for the stdout next to it leaves no trace to read: neither the stdout as written nor its envelope.
  if (recipe?.problem) {
    reasons.push(`relevé de la recette inutilisable : ${mask(recipe.problem)}.`);
    return result;
  }
  // Same rule as the catalogue (proof-rules.ts): a path that was not attempted, whose trace states the other result
  // or does not establish the result of its run, stays unknown.
  const problem = pathResultProblem(summary, declaredResult, content);
  if (problem) {
    reasons.push(problem.kind === 'contredit'
      ? `Résultat contredit par la trace : à garder inconnu (${problem.reason}).`
      : problem.kind === 'non-établi'
        ? `Résultat du parcours non établi par la trace : à garder inconnu (${problem.reason}).`
        : `Cas non tenté rangé ${declaredResult} : à garder inconnu (${problem.reason}).`);
    return result;
  }

  // The manifest the catalogue will read, checked by the catalogue's own schema before anything else.
  const origin = options.lot ? `${options.lot}/${source}` : source;
  const stem = emittedStem(result.featureId ?? 'preuve', origin);
  // Masking never breaks a JSON: each string is masked decoded, and each text of the envelope before it is serialized.
  const privateNames = options.privateNames ?? [];
  const maskedTrace = raw === null ? null
    : recipe?.report ? recipeEnvelope(recipe.report, raw.toString('utf8'), privateNames) : maskTrace(raw.toString('utf8'), privateNames);
  // What the catalogue will re-read: the masked excerpts, then each effect the masked summary quotes.
  const maskedObserved = effectsToReread(mask(summary), observed.map(mask));
  const manifest: Record<string, unknown> = {
    schemaVersion: record.schemaVersion, featureId: record.featureId, kind: record.kind, result: record.result,
    date: record.date, revision: record.revision,
    artifact: `docs/preuves/traces/${stem}${result.recette ? '.json' : emittedExtension(located ?? artifact ?? '')}`,
    summary: mask(summary),
    ...(record.sourceDigest === undefined ? {} : { sourceDigest: record.sourceDigest }),
    artifactSha256: maskedTrace === null ? null : SHA(maskedTrace),
    observed: maskedObserved,
    lane: result.lane, prerequisites: result.prerequisites,
    importedFrom: { ...(options.lot ? { lot: options.lot } : {}), proof: source, artifact: located, artifactSha256: result.artifactSha256,
      ...(result.recette && recipeFile ? { recette: result.recette, recetteSha256: SHA(readFileSync(recipeFile)) } : {}) },
  };
  const schema = proofSchemaProblems({ ...manifest, artifactSha256: manifest.artifactSha256 ?? undefined,
    observed: maskedObserved.length ? maskedObserved : undefined }, { file: true });
  if (schema.length) reasons.push(`Schéma du catalogue : ${schema.join(', ')}.`);
  if (options.featureIds && result.featureId && !options.featureIds.has(result.featureId)) {
    reasons.push(`fonctionnalité inconnue du catalogue : « ${result.featureId} ».`);
  }
  if (!revision || !/^[0-9a-f]{40}$/i.test(revision)) reasons.push('Révision absente ou abrégée (SHA complet exigé).');
  const declaredSha = text(record.artifactSha256);
  if (!content) reasons.push(`artefact introuvable, vide, lien ou hors du lot : ${artifact ?? 'aucun'}.`);
  else if (declaredSha && declaredSha.toLowerCase() !== result.artifactSha256) reasons.push('empreinte déclarée différente de l’artefact relu.');
  else if (observed.length === 0) reasons.push('aucun effet observable à relire dans le résumé ni dans `observed`.');
  else if (effects.inCapture.length) {
    reasons.push(`effet promis montré seulement par une capture de terminal : ${effects.inCapture.map((item) => `« ${item} »`).join(', ')} `
      + '(la saisie s’y mêle à la sortie : il faut une sortie écrite à part).');
  } else if (effects.unlabeled.length) {
    reasons.push('effet promis présent seulement dans du texte que la lecture ne rattache à aucune sortie : '
      + `${effects.unlabeled.map((item) => `« ${item} »`).join(', ')} (texte brut hors JSON, ou JSON sérialisé au-delà de quatre niveaux : `
      + 'il faut une sortie étiquetée, par le relevé de la recette ou un champ JSON).');
  } else if (effects.inputOnly.length) reasons.push(`effet promis présent seulement dans l’entrée de la trace : ${effects.inputOnly.map((item) => `« ${item} »`).join(', ')}.`);
  else if (missing.length) reasons.push(`effet promis absent de l’artefact : ${missing.map((item) => `« ${item} »`).join(', ')}.`);
  else if (maskedTrace !== null) {
    // The catalogue reads the masked trace: each effect must survive the masking.
    // An excerpt reduced to placeholders (`<chemin>`, `<nom>`…) no longer proves anything.
    const lost = [...new Set([...checkEffects(readTrace(maskedTrace), maskedObserved).missing, ...maskedObserved.filter(onlyMaskedData)])];
    if (lost.length) reasons.push(`effet perdu au masquage des données personnelles : ${lost.map((item) => `« ${item} »`).join(', ')}.`);
  }
  // The catalogue shows where and on what a proof ran: an unknown lane or environment is qualified before import.
  if (!result.lane) reasons.push('voie absente : à qualifier avant import (complément attesté par la trace).');
  if (!result.prerequisites) reasons.push('prérequis absents : à qualifier avant import (complément attesté par la trace).');
  if (reasons.length === 0) {
    result.decision = 'importable';
    result.observedResult = declaredResult;
    result.manifest = manifest;
  }
  return result;
}

/** Qualify every `*.json` directly under `directory` (relative to the lot root). */
export function qualifyProofDirectory(root: string, directory: string, options: QualifyOptions = {}): QualifiedProof[] {
  const absolute = path.join(root, directory);
  if (!existsSync(absolute)) return [];
  return readdirSync(absolute).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const source = path.posix.join(directory.split(path.sep).join('/'), name);
    let candidate: unknown = null;
    try { candidate = JSON.parse(readFileSync(path.join(absolute, name), 'utf8')); } catch { /* reported below */ }
    return qualifyProofCandidate(root, source, candidate, options);
  });
}

export interface EmittedFiles {
  /** Manifest written, relative to the destination root. */
  manifest: string;
  /** Masked trace written, relative to the destination root. */
  trace: string;
}

/** Write any file only once: the same bytes are accepted, other bytes are refused. */
function writeOnce(file: string, content: string): void {
  if (existsSync(file)) {
    if (readFileSync(file, 'utf8') === content) return;
    throw new Error(`Fichier déjà présent avec un autre contenu : ${file}`);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, { flag: 'wx' });
}

/**
 * Write the manifest and the masked trace of an importable candidate under
 * `destination` (a repository root or a staging copy of it). The trace is
 * masked again from the lot, with the private names of the qualification
 * (wrapped again with its report when the recipe vouched for it), and must
 * match the digest the recipe recorded.
 */
export function writeEmittedProof(lotRoot: string, qualified: QualifiedProof, destination: string,
  options: Pick<QualifyOptions, 'privateNames'> = {}): EmittedFiles {
  const manifest = qualified.manifest;
  if (qualified.decision !== 'importable' || !manifest || !qualified.artifact) {
    throw new Error(`Candidat non importable : ${qualified.source}`);
  }
  const privateNames = options.privateNames ?? [];
  const file = resolvedArtifact(lotRoot, qualified.artifact, qualified.recette !== null);
  const raw = file ? readFileSync(file) : null;
  const recipeFile = raw !== null && qualified.recette ? resolvedArtifact(lotRoot, qualified.recette) : null;
  const recipe = raw !== null && recipeFile ? recipeReport(readFileSync(recipeFile), raw) : null;
  const trace = raw === null ? null
    : qualified.recette ? (recipe?.report ? recipeEnvelope(recipe.report, raw.toString('utf8'), privateNames) : null)
      : maskTrace(raw.toString('utf8'), privateNames);
  if (trace === null || SHA(trace) !== manifest.artifactSha256) {
    throw new Error(`Trace changée depuis la qualification : ${qualified.artifact}`);
  }
  const traceRelative = String(manifest.artifact);
  const manifestRelative = `docs/preuves/${path.posix.basename(traceRelative, path.posix.extname(traceRelative))}.json`;
  writeOnce(path.join(destination, traceRelative), trace);
  writeOnce(path.join(destination, manifestRelative), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest: manifestRelative, trace: traceRelative };
}
