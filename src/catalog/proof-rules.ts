/**
 * Rules shared by the import recipe (`proof-qualification.ts`) and the
 * catalogue reader (`status.ts`): the schema of a proof manifest, the result
 * of its path (not attempted, contradicted, not established or attested by the
 * trace), the effects a proof must show and their published wording, and the
 * masking of personal paths. A manifest the recipe declares importable
 * is checked by these same functions, so the catalogue cannot ignore it or read
 * it differently.
 */
import { isExecutionReport, isInputRole, reportControlProblem, rewriteStrings, topLevelValues } from './trace-reading.js';

// Word boundaries: `\b` does not see the end of « TESTÉ » (É is not an ASCII word character).
const START = '(?<![\\p{L}\\p{N}_])';
const END = '(?![\\p{L}\\p{N}_])';
const NOT_ATTEMPTED_WORDS = 'NON[ -]TEST[ÉE]+S?|NON[ -]PROUV[ÉE]+S?|non tent[ÉE]+S?|not[ _-]?(?:tested|attempted|run)|untested|skipped|non ex[ÉE]cut[ÉE]+S?';
// A summary that opens on one of these declares the path itself unexecuted, whatever its result.
const LEAD = new RegExp(`^[\\s*_#>-]*(?:${NOT_ATTEMPTED_WORDS})${END}`, 'iu');
// A failure needs an attempt: these words anywhere in a failed summary contradict it.
const ANYWHERE = new RegExp(`${START}(?:NON[ -]TEST[ÉE]+S?|non tent[ÉE]+S?|not[ _-]?(?:tested|attempted)|untested)${END}`, 'iu');
// « non exécuté » inside a sentence often qualifies something else (« lu dans le paquet, non exécuté »).
// It declares a non-attempt when its subject is the path itself, or when a missing dependency explains it.
const PATH_NOUN = '(?:commandes?|parcours|tests?|essais?|sc[ée]narios?|cas|recettes?|bancs?|appels?|lancements?|[ée]tapes?|requ[êe]tes?|tours?'
  + '|binaires?|programmes?|scripts?|processus|commands?|runs?|paths?|cases?|scenarios?|steps?|calls?|binar(?:y|ies)|programs?|process(?:es)?)';
// The subject may carry one short complement (« le scénario de recette »); anything longer is not read (see docs/catalog/README.md).
const SUBJECT = `${START}${PATH_NOUN}(?:\\s+(?:de|du|des|d['’]|of)\\s*[\\p{L}\\p{N}_-]+)?`;
const NOT_EXECUTED = '(?:non[ -]ex[ée]cut[ée]+s?|non[ -]lanc[ée]+s?|not[ _-](?:executed|run|launched))';
const RUN_VERB_FR = '(?:ex[ée]cut|lanc|tent|d[ée]marr|d[ée]clench|d[ée]roul|tourn)';
const RUN_VERB_EN = '(?:run|ran|executed|launched|started|attempted)';
const ARTICLE = `(?:(?:le|la|les|l['’]|ce|cette|ces|the|this|these|its|son|sa|ses)\\s*)?`;
const SUBJECT_NOT_EXECUTED = new RegExp([
  // « commande non exécutée », « the command was not run »
  `${SUBJECT}\\s+(?:(?:was|were|is|are)\\s+)?${NOT_EXECUTED}${END}`,
  // « le scénario n’a pas pu être exécuté », « le test n’a jamais été lancé », « les tests n’ont pas tourné »
  `${SUBJECT}\\s+n['’](?:a|ont|est|sont)\\s+(?:(?:pas|jamais|point)\\s+)?(?:pu\\s+)?(?:être\\s+|été\\s+|se\\s+|s['’])?${RUN_VERB_FR}`,
  // « le parcours ne s’est pas lancé », « la commande ne se lance pas », « le test ne démarre jamais »
  `${SUBJECT}\\s+ne\\s+(?:s['’](?:est|sont)\\s+(?:pas|jamais)\\s+|(?:se\\s+|s['’])?(?=${RUN_VERB_FR}\\p{L}*\\s+(?:pas|jamais)))${RUN_VERB_FR}`,
  // « the scenario could not be run », « the command did not run », « the test was never started »
  `${SUBJECT}\\s+(?:could\\s+not|couldn['’]t|cannot|can['’]t|did\\s+not|didn['’]t|does\\s+not|doesn['’]t|was\\s+never|were\\s+never|never|`
    + `(?:has|have)\\s+not\\s+been|(?:hasn|haven)['’]t\\s+been|(?:was|were)\\s+not|(?:wasn|weren)['’]t)\\s+(?:be\\s+|been\\s+)?${RUN_VERB_EN}${END}`,
  // « impossible de lancer la commande », « unable to execute the test », « n’a pas pu lancer le scénario »
  `${START}(?:impossible\\s+(?:d['’]ex[ée]cuter|de\\s+(?:lancer|d[ée]marrer|tenter))|n['’](?:a|ont)\\s+pas\\s+pu\\s+(?:lancer|ex[ée]cuter|d[ée]marrer)`
    + `|(?:unable\\s+to|could\\s+not|couldn['’]t|cannot|can['’]t|failed\\s+to)\\s+(?:run|execute|launch|start))\\s+${ARTICLE}${PATH_NOUN}${END}`,
].join('|'), 'iu');
const NOT_EXECUTED_FOR_LACK = new RegExp(
  `${START}${NOT_EXECUTED}\\s*,?\\s+(?:faute\\s+d|par\\s+manque|en\\s+l['’]absence|car\\s|parce\\s|due\\s+to|because|for\\s+lack)`,
  'iu',
);

/**
 * Why the declared result of a proof cannot be kept: its path was not
 * attempted, its trace states another result, or the trace does not establish
 * the result of the run it attests.
 */
export interface PathResultProblem {
  kind: 'non-tenté' | 'contredit' | 'non-établi';
  reason: string;
}

/**
 * Why the declared result of a proof cannot be kept, or null when it can.
 *
 * The run a trace attests is the one its top level describes: the JSON values
 * read at the top of the trace (the whole trace, or each value opening a
 * line), and for a text output wrapped by the import recipe, the report of the
 * canonical recipe and the stdout it vouches for (`RECIPE_ENVELOPE_KEYS`). Their
 * `result` field and their integer exit code (`exitCode`, `exit_code`) state
 * the outcome of that run; a nested step or check is not the path.
 *
 * A code agrees with a verdict when it is 0 for a success and any other
 * integer for a failure. A `result` without verdict (`unknown`, `not_tested`,
 * `skipped`, `error`…) leaves the path unknown; the other verdict, or a code
 * that disagrees with the manifest or with the verdict written beside it,
 * contradicts it; a status the trace does not tie to the run leaves the result
 * not established: an exit code that is no integer, a status in an entry
 * written by the user, the system or the developer (`"role": "user"`, any
 * case), or a verdict and a code found only in nested steps.
 *
 * The free text never promotes a proof: a summary opening on « NON TESTÉ »
 * keeps any proof unknown, and a sentence saying that the path did not run
 * keeps a success unknown whatever the trace says. Only a failure that the
 * trace attests (a non-zero code at its top level, and nothing undecided,
 * unestablished or discordant) may name a secondary step left unexecuted. A
 * failed summary also says « non testé » of its path anywhere; a success may
 * name an aspect left untested (docs/catalog/README.md).
 */
export function pathResultProblem(summary: string, result: unknown, trace?: string | null): PathResultProblem | null {
  const text = summary.normalize('NFC');
  const lead = LEAD.exec(text);
  if (lead) return { kind: 'non-tenté', reason: `le résumé s’ouvre sur « ${lead[0].replace(/^[\s*_#>-]+/u, '')} »` };
  const statement = trace ? traceStatement(trace.normalize('NFC')) : null;
  const contradiction = statement?.verdicts.find((verdict) => verdict !== result);
  // The exit code of the attested run agrees with the manifest: 0 for a success, any other integer for a failure.
  const wrongCode = statement?.codes.find((code) => (result === 'failed' ? code === 0 : code !== 0));
  const attestedFailure = result === 'failed' && !!statement && !statement.undecided && !statement.unestablished
    && !statement.discordant && contradiction === undefined && wrongCode === undefined && statement.codes.some((code) => code !== 0);
  if (!attestedFailure) {
    const match = (result === 'failed' ? ANYWHERE.exec(text) : null) ?? SUBJECT_NOT_EXECUTED.exec(text) ?? NOT_EXECUTED_FOR_LACK.exec(text);
    if (match) return { kind: 'non-tenté', reason: `${result === 'failed' ? 'le résumé d’échec dit' : 'le résumé dit'} « ${match[0].trim()} »` };
  }
  if (statement?.undecided) return { kind: 'non-tenté', reason: statement.undecided };
  if (statement?.unestablished) return { kind: 'non-établi', reason: statement.unestablished };
  if (statement?.discordant) return { kind: 'contredit', reason: statement.discordant };
  if (contradiction) return { kind: 'contredit', reason: `la trace déclare « ${contradiction} » au premier niveau, le manifeste « ${String(result)} »` };
  if (wrongCode !== undefined) {
    return { kind: 'contredit', reason: `la trace porte le code de sortie ${wrongCode} au premier niveau, le manifeste « ${String(result)} »` };
  }
  return null;
}

/** Why a proof describes a path that was not attempted, or null (a contradicted result is reported by `pathResultProblem`). */
export function notAttemptedReason(summary: string, result: unknown, trace?: string | null): string | null {
  const problem = pathResultProblem(summary, result, trace);
  return problem?.kind === 'non-tenté' ? problem.reason : null;
}

// The verdicts of a path, as a trace writes them in a `result` field: those of the manifest, and those of a path left without verdict.
const VERDICT = /^(?:passed|failed)$/iu;
const NOT_TESTED_RESULT = /^(?:not[ _-]?tested|untested|skipped|not[ _-]?run|non[ _-]?test[ée]+)$/iu;
const NO_VERDICT = /^(?:not[ _-]?tested|untested|skipped|not[ _-]?run|non[ _-]?test[ée]+|unknown|inconnu|error|errored)$/iu;
const NO_VERDICT_TEXT = /"result"\s*:\s*"(not[ _-]?tested|untested|skipped|not[ _-]?run|non[ _-]?test[ée]+|unknown|inconnu|error|errored)"/iu;

const undecidedReason = (value: string): string => (NOT_TESTED_RESULT.test(value)
  ? 'la trace déclare un résultat non testé' : `la trace déclare le résultat « ${value} »`);

// The fields of a JSON value that hold the exit code of its run.
const CODE_KEYS = ['exitCode', 'exit_code'] as const;

/**
 * Keys, in this order, of the trace the import recipe reads and emits for a
 * text output vouched for by the report of the canonical recipe
 * (`<trace>.recette.json`): the command, its exit code, no signal, the digest
 * of its stdout, that stdout and the tail of its stderr.
 */
export const RECIPE_ENVELOPE_KEYS = ['command', 'exitCode', 'signal', 'stdoutSha256', 'capture', 'stdout', 'stderrTail'] as const;

/** The stdout held by a trace written by the import recipe (exactly the keys of `RECIPE_ENVELOPE_KEYS`), or null. */
function envelopeStdout(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== RECIPE_ENVELOPE_KEYS.length || !RECIPE_ENVELOPE_KEYS.every((key) => keys.includes(key))) return null;
  const stdout = (value as Record<string, unknown>).stdout;
  return typeof stdout === 'string' ? stdout : null;
}

/** What the top level of a trace states about the run it attests. */
interface TraceStatement {
  /** Verdicts (`passed`, `failed`) of the top-level `result` fields. */
  verdicts: string[];
  /** Integer exit codes of the top-level values. */
  codes: number[];
  /** Why the trace leaves the path without verdict, or null. */
  undecided: string | null;
  /** Why the trace does not establish the result of the run it attests, or null. */
  unestablished: string | null;
  /** A top-level verdict written beside a code that disagrees with it, or null. */
  discordant: string | null;
  /** True when a nested step or check carries a verdict or an exit code. */
  nested: boolean;
}

/** A `result` without verdict nested anywhere in a JSON value (walked without recursion: a parsed value may be deep). */
function nestedWithoutVerdict(value: unknown): string | null {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    for (const [key, item] of Object.entries(current)) {
      if (key === 'result' && typeof item === 'string' && NO_VERDICT.test(item.trim())) return item.trim();
      pending.push(item);
    }
  }
  return null;
}

/** True when an object nested in `record` (not `record` itself) carries a verdict or an exit code. */
function nestedStatus(record: Record<string, unknown>): boolean {
  const pending: unknown[] = [];
  for (const item of Object.values(record)) pending.push(item);
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object') continue;
    if (!Array.isArray(current)) {
      const nested = current as Record<string, unknown>;
      if (typeof nested.result === 'string' && VERDICT.test(nested.result.trim())) return true;
      if (CODE_KEYS.some((key) => nested[key] !== undefined)) return true;
    }
    for (const item of Object.values(current)) pending.push(item);
  }
  return false;
}

/** True when a JSON object carries a status of a run: a `result` word, an exit code, or a nested one. */
function carriesStatus(record: Record<string, unknown>): boolean {
  const result = typeof record.result === 'string' ? record.result.trim() : null;
  return (result !== null && (VERDICT.test(result) || NO_VERDICT.test(result)))
    || CODE_KEYS.some((key) => record[key] !== undefined) || nestedStatus(record) || nestedWithoutVerdict(record) !== null;
}

/**
 * Read one JSON value found at the top of a trace; a top-level array holds
 * such values. An entry written by the user, the system or the developer is
 * input to the path: a status there is not its outcome. Otherwise its own
 * `result` and exit code govern: a nested step `skipped` under a top-level
 * `failed` is a secondary step of an executed run. A `result` that is no
 * verdict word (an object returned by a JSON-RPC call, a free text) says
 * nothing of the path; then, as without `result`, nothing says which step is
 * the path, so any nested step without verdict leaves it unknown.
 */
function readStatement(value: unknown, statement: TraceStatement): void {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index -= 1) pending.push(current[index]);
      continue;
    }
    if (!current || typeof current !== 'object') continue;
    const record = current as Record<string, unknown>;
    if (isInputRole(record.role)) {
      if (carriesStatus(record)) statement.unestablished ??= `la trace porte un statut dans une entrée de rôle « ${String(record.role).trim()} »`;
      continue;
    }
    const codes: number[] = [];
    for (const key of CODE_KEYS) {
      const code = record[key];
      if (code === undefined) continue;
      if (typeof code === 'number' && Number.isInteger(code)) codes.push(code);
      else statement.unestablished ??= `la trace porte un code de sortie illisible (« ${key} » n’est pas un entier)`;
    }
    for (const code of codes) statement.codes.push(code);
    if (isExecutionReport(record)) {
      const problem = reportControlProblem(record);
      if (problem) statement.unestablished ??= problem;
    }
    const result = typeof record.result === 'string' ? record.result.trim() : null;
    if (result !== null && NO_VERDICT.test(result)) {
      statement.undecided ??= undecidedReason(result);
    } else if (result !== null && VERDICT.test(result)) {
      const verdict = result.toLowerCase();
      statement.verdicts.push(verdict);
      const discordant = codes.find((code) => (verdict === 'failed' ? code === 0 : code !== 0));
      if (discordant !== undefined) statement.discordant ??= `la trace déclare « ${verdict} » avec le code de sortie ${discordant}`;
    } else {
      const nested = nestedWithoutVerdict(current);
      if (nested) statement.undecided ??= undecidedReason(nested);
    }
    if (nestedStatus(record)) statement.nested = true;
  }
}

/**
 * What a trace states about the run it attests, read from the JSON values at
 * its top level (`topLevelValues` of `trace-reading.ts`, the values the output
 * view reads too). A trace written by the import recipe also states what its
 * stdout says at its own top level: wrapping a text never reads it more
 * loosely. Text left outside every parsed value (a truncated or invalid JSON)
 * keeps the flat reading of a `result` without verdict. A trace or a stdout
 * opening on « NON TESTÉ » leaves its path unknown. A verdict or a code found
 * only in nested steps does not establish the result of the path.
 */
function traceStatement(trace: string): TraceStatement {
  const statement: TraceStatement = { verdicts: [], codes: [], undecided: null, unestablished: null, discordant: null, nested: false };
  const texts = [trace];
  const outside: string[] = [];
  for (let index = 0; index < texts.length; index += 1) {
    const read = topLevelValues(texts[index]!);
    for (const { value } of read.values) {
      readStatement(value, statement);
      const stdout = index === 0 ? envelopeStdout(value) : null;
      if (stdout !== null) texts.push(stdout);
    }
    for (const part of read.outside) outside.push(part);
  }
  const flat = NO_VERDICT_TEXT.exec(outside.join('\n').replace(/\s+/g, ' '));
  if (flat) statement.undecided ??= undecidedReason(flat[1]!);
  for (const text of texts) {
    if (/^NON[ -]TEST/iu.test(text.replace(/\s+/g, ' ').trim())) statement.undecided ??= 'la trace s’ouvre sur « NON TESTÉ »';
  }
  if (statement.nested && statement.verdicts.length === 0 && statement.codes.length === 0) {
    statement.unestablished ??= 'la trace ne porte un verdict ou un code de sortie que dans une étape imbriquée';
  }
  return statement;
}

const QUOTED = /«\s*([^»]+?)\s*»|“([^”]+)”|`([^`]+)`|"([^"]+)"/g;
const CODE_REFERENCE = /^(?:[\w@.-]+\/)*[\w@.-]+\.(?:ts|tsx|js|mjs|cjs|json|md|py|rs|toml|ya?ml)(?::\d+(?:-\d+)?)?$/;
const VARIABLE_NAME = /^[A-Z][A-Z0-9_]{2,}$/;
// Identifiers and calls quoted in a summary point at code, not at an observed effect.
const CODE_IDENTIFIER = /^(?:[a-z_$][\w$]*[A-Z][\w$]*|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+|[\w$.]+\(.*\))$/;

const spaced = (value: string): string => value.replace(/\s+/g, ' ').trim();

/** Literal effects promised by a summary: quoted excerpts, minus code references and variable names. */
export function promisedEffects(summary: string): string[] {
  const effects: string[] = [];
  for (const match of summary.matchAll(QUOTED)) {
    const excerpt = spaced(match[1] ?? match[2] ?? match[3] ?? match[4] ?? '');
    if (excerpt.length < 3 || CODE_REFERENCE.test(excerpt) || VARIABLE_NAME.test(excerpt) || CODE_IDENTIFIER.test(excerpt)) continue;
    if (!effects.includes(excerpt)) effects.push(excerpt);
  }
  return effects;
}

/**
 * Effects a proof must show, in order: the declared excerpts (`observed`), then
 * each effect its summary quotes that they do not already hold. Shared by the
 * import recipe and the catalogue, so an excerpt list never hides a promise.
 */
export function effectsToReread(summary: string, declared: readonly string[] | null | undefined): string[] {
  const effects = [...(declared ?? [])];
  for (const effect of promisedEffects(summary)) {
    if (!effects.some((item) => spaced(item) === effect)) effects.push(effect);
  }
  return effects;
}

/**
 * What the catalogue publishes for a re-read proof instead of its free
 * summary, which may claim more than the trace shows: the effects read again
 * in the trace, in their canonical wording, and nothing else.
 */
export function canonicalSummary(effects: readonly string[]): string {
  const quoted = effects.map((effect) => `« ${spaced(effect)} »`);
  if (quoted.length === 0) return 'Trace vérifiée par son empreinte ; aucun effet relu.';
  return `${quoted.length === 1 ? 'Effet relu' : 'Effets relus'} dans la trace : ${quoted.join(', ')}.`;
}

const SHA256 = /^[0-9a-f]{64}$/i;

export interface ProofSchemaOptions {
  /** A file of `docs/preuves/` also carries `schemaVersion: 1` and its `featureId`. */
  file?: boolean;
}

/**
 * Problems that make the catalogue ignore a proof, in the order they are
 * checked. An empty list means the manifest is well formed; the trace itself
 * (presence, digest, effects) is checked by the reader.
 */
export function proofSchemaProblems(value: unknown, options: ProofSchemaOptions = {}): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['objet JSON attendu'];
  const proof = value as Record<string, unknown>;
  const problems: string[] = [];
  if (options.file) {
    if (proof.schemaVersion !== 1) problems.push('schemaVersion 1 attendu');
    if (typeof proof.featureId !== 'string' || !proof.featureId.trim()) problems.push('featureId absent');
  }
  if (proof.kind !== 'integration' && proof.kind !== 'field') problems.push('kind integration ou field attendu');
  if (proof.result !== 'passed' && proof.result !== 'failed') problems.push('result passed ou failed attendu');
  if (typeof proof.revision !== 'string' || !/^[0-9a-f]{7,40}$/i.test(proof.revision)) problems.push('révision hexadécimale de 7 à 40 caractères attendue');
  if (typeof proof.date !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(proof.date) || Number.isNaN(Date.parse(proof.date))) {
    problems.push('date ISO avec heure attendue');
  }
  if (typeof proof.artifact !== 'string' || !(proof.artifact.startsWith('docs/preuves/') || proof.artifact.startsWith('tests/integration/'))) {
    problems.push('artefact sous docs/preuves/ ou tests/integration/ attendu');
  }
  if (typeof proof.summary !== 'string' || proof.summary.length === 0) problems.push('résumé absent');
  if (proof.sourceDigest !== undefined && (typeof proof.sourceDigest !== 'string' || !SHA256.test(proof.sourceDigest))) {
    problems.push('sourceDigest SHA-256 attendu');
  }
  if (proof.artifactSha256 !== undefined && (typeof proof.artifactSha256 !== 'string' || !SHA256.test(proof.artifactSha256))) {
    problems.push('artifactSha256 SHA-256 attendu');
  }
  if (proof.observed !== undefined && (!Array.isArray(proof.observed) || proof.observed.length === 0
    || !proof.observed.every((excerpt) => typeof excerpt === 'string' && excerpt.trim().length > 0))) {
    problems.push('observed : liste d’extraits non vides attendue');
  }
  return problems;
}

// A personal absolute path names the operator and the machine: it must not leave the lot.
// JSON writes a Windows separator as `\\`, so both spellings are masked. A POSIX path ends before an escaped
// line break or tab of a JSON string (`\n`, `\r`, `\t`): the next line is not part of it.
const PRIVATE_PATH = /(?:\/(?:home|data|Users)\/[^\s/"'`,;)\\]+|\/root(?=[/\s"'`,;)\\]|$))(?:\/(?:[^\s"'`,;)\\]|\\(?![nrt]))*)?|[A-Za-z]:(?:\\\\|\\)Users(?:\\\\|\\)[^\s\\"'`,;)]+(?:[/\\][^\s"'`,;)]*)?/gu;

// A long listing (`ls -l`) names the owner and the group of each file, i.e. the operator's login.
// A line starts the text, follows a blank, a quote or an escaped `\n` of a JSON string.
const LISTING_OWNER = /(?<=^|[\s"'`>]|\\[nrt])([-dlcbps][r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-][.+@]?[ \t]+\d+[ \t]+)(\S+)([ \t]+)(\S+)(?=[ \t]+\d)/gmu;
const PLACEHOLDER = /<(?:chemin|nom|utilisateur|groupe)>/gu;

const escapedForRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * Replace each personal absolute path by `<chemin>`, the owner and the group
 * of a long listing by `<utilisateur> <groupe>`, and each private name (login,
 * machine; whole words, any case, 3 characters or more) by `<nom>`.
 */
export function maskPrivateData(value: string, privateNames: readonly string[] = []): string {
  return privateDataMasker(privateNames)(value);
}

function privateDataMasker(privateNames: readonly string[]): (value: string) => string {
  const names = [...new Set(privateNames.map((name) => name.trim()).filter((name) => name.length >= 3))]
    .sort((left, right) => right.length - left.length);
  // A name may open a line of a JSON string, right after an escaped line break or tab (`\n`, `\r`, `\t`).
  const word = names.length === 0 ? null
    : new RegExp(`(?:(?<![\\p{L}\\p{N}_])|(?<=\\\\[nrt]))(?:${names.map(escapedForRegExp).join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
  return (value) => {
    const masked = value.replace(PRIVATE_PATH, '<chemin>').replace(LISTING_OWNER, '$1<utilisateur>$3<groupe>');
    return word ? masked.replace(word, '<nom>') : masked;
  };
}

/**
 * `maskPrivateData` applied to a trace without breaking its JSON: each JSON
 * string is masked decoded, as the catalogue reads it, then encoded again
 * (`rewriteStrings`). A path never swallows the backslash of an escaped quote,
 * and a path or a name hidden by escapes (`\/`, `a`) is masked.
 */
export function maskTrace(value: string, privateNames: readonly string[] = []): string {
  return rewriteStrings(value, privateDataMasker(privateNames));
}

/** True when a masked excerpt keeps nothing but placeholders: it no longer proves anything. */
export function onlyMaskedData(excerpt: string): boolean {
  return !/[\p{L}\p{N}]/u.test(excerpt.replace(PLACEHOLDER, ''));
}
