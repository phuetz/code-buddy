import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';
import { canonicalSummary, effectsToReread, pathResultProblem, proofSchemaProblems } from './proof-rules.js';
import { traceShowsEffects } from './trace-reading.js';

export type CatalogState = 'vrai' | 'faux' | 'inconnu';
export type EntryKind = 'cli' | 'tool' | 'route' | 'channel';
export const STALE_PROOF_REASON = 'Preuve ancienne ou révision courante inconnue.';
/** Reason shown by an entry whose only proofs carry no trace digest or no effect to read again. */
export const UNVERIFIED_PROOF_REASON = 'Preuve non vérifiée (empreinte d’artefact ou effet relu manquant) : à requalifier par l’importeur.';

export interface CatalogProof {
  date: string;
  revision: string;
  artifact: string;
  kind: 'integration' | 'field';
  result: 'passed' | 'failed';
  /** Free text of the author: never published, the catalogue shows the canonical wording of the effects it read again. */
  summary: string;
  sourceDigest?: string;
  /** SHA-256 of the trace when the proof was recorded; without it, or when the trace no longer matches, the proof is not kept. */
  artifactSha256?: string;
  /** Literal excerpts showing the effect; each must appear in an output of the trace. */
  observed?: string[];
}

interface FeatureDefinition {
  id: string;
  title: string;
  domain?: string;
  benefit?: { en: string; fr: string };
  verificationLimit?: string;
  discoveryKey?: string;
  codePaths?: string[];
  entrypoint?: { kind: EntryKind; checks: Array<{ file: string; contains: string }> };
  introducedIn?: string;
  proofs?: CatalogProof[];
}

interface Inventory { schemaVersion: number; features: FeatureDefinition[] }

export interface CatalogFeature {
  id: string;
  title: string;
  domain: string | null;
  benefit: { en: string; fr: string } | null;
  entryKind: EntryKind | null;
  states: { coded: CatalogState; wired: CatalogState; testedInSituation: CatalogState; deployed: CatalogState };
  lastProof: CatalogProof | null;
  latestEvidence: CatalogProof | null;
  reasons: string[];
}

export interface CatalogStatus {
  schemaVersion: 1;
  generatedAt: string;
  sourceRevision: string | null;
  installedVersion: string | null;
  features: CatalogFeature[];
  warnings: string[];
}

export interface CatalogOptions {
  root: string;
  revision?: string | null;
  installed?: { confirmed: boolean; version: string };
  now?: () => Date;
}

function within(root: string, relative: string): string | null {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return null;
  const file = path.resolve(root, relative);
  if (!file.startsWith(`${root}${path.sep}`) || !existsSync(file)) return null;
  try {
    const real = realpathSync(file);
    return real.startsWith(`${realpathSync(root)}${path.sep}`) ? real : null;
  } catch { return null; }
}

function locatedFile(root: string, relative: string): string | null {
  const direct = within(root, relative);
  if (direct) return direct;
  // npm packages ship dist/ rather than src/. Match the emitted module.
  if (relative.startsWith('src/') && relative.endsWith('.ts')) {
    return within(root, `dist/${relative.slice(4, -3)}.js`);
  }
  return null;
}

function codeTokens(source: string, fileName: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest);
  const tokens: string[] = [];
  // Syntax children include punctuation (even in incomplete fragments), but
  // preserve the parser's boundaries for JSX, regexes and template spans.
  function visit(node: ts.Node): void {
    if (node.pos === node.end || ts.isJSDoc(node)) return;
    if (!ts.isToken(node)) {
      for (const child of node.getChildren(file)) visit(child);
    } else if (ts.isStringLiteralLike(node)) {
      tokens.push(`string:${node.text}`);
    } else if (ts.isJsxText(node)) {
      // JSX trims indentation next to line breaks, not inline spaces or NBSP.
      const text = node.text.replace(/\t/g, ' ').split(/\r\n?|\n/).map((line, i, lines) => {
        if (i > 0) line = line.replace(/^ +/, '');
        if (i < lines.length - 1) line = line.replace(/(?<! ) +$/, '');
        return line;
      }).filter(Boolean).join(' ');
      if (text) tokens.push(`jsx:${text}`);
    } else {
      const text = node.getText(file);
      if (ts.isNumericLiteral(node) || (node.kind >= ts.SyntaxKind.FirstPunctuation && node.kind <= ts.SyntaxKind.LastPunctuation)) {
        // Preserve the original reader's fragment boundaries (?. and 3.14).
        tokens.push(...text.match(/[\w$]+|[^\w$]/g) ?? []);
      } else if (text) tokens.push(text);
    }
  }
  visit(file);
  return tokens;
}

function fileTokens(file: string, byFile: Map<string, string[]>): string[] {
  let tokens = byFile.get(file);
  if (!tokens) {
    tokens = codeTokens(readFileSync(file, 'utf8'), file);
    byFile.set(file, tokens);
  }
  return tokens;
}

function discoveredNames(root: string, fileName: string, kind: 'cli' | 'tool', byFile: Map<string, string[]>): string[] {
  const file = locatedFile(root, fileName);
  if (!file) return [];
  const tokens = fileTokens(file, byFile);
  const names = new Set<string>();
  if (kind === 'cli') {
    for (let i = 0; i < tokens.length; i++) {
      const lazy = tokens[i] === 'addLazyCommandGroup' && tokens[i + 1] === '('
        && tokens[i + 2] === 'program' && tokens[i + 3] === ',';
      const direct = tokens[i] === 'program' && tokens[i + 1] === '.'
        && tokens[i + 2] === 'command' && tokens[i + 3] === '(';
      const name = tokens[i + 4];
      if ((lazy || direct) && name?.startsWith('string:')) names.add(name.slice(7).split(' ')[0]!);
    }
  } else {
    const start = tokens.indexOf('TOOL_METADATA');
    if (start < 0) return [];
    let arrayStart = start;
    while (arrayStart < tokens.length && tokens[arrayStart] !== '=') arrayStart++;
    while (arrayStart < tokens.length && tokens[arrayStart] !== '[') arrayStart++;
    let bracketDepth = 0;
    let objectDepth = 0;
    for (let i = arrayStart; i < tokens.length; i++) {
      if (tokens[i] === '[') bracketDepth++;
      else if (tokens[i] === ']') {
        bracketDepth--;
        if (bracketDepth === 0) break;
      } else if (tokens[i] === '{') objectDepth++;
      else if (tokens[i] === '}') objectDepth--;
      else if (objectDepth === 1 && tokens[i] === 'name' && tokens[i + 1] === ':'
        && tokens[i + 2]?.startsWith('string:')) {
        names.add(tokens[i + 2]!.slice(7));
      }
    }
  }
  return [...names].filter(Boolean).sort();
}

function containsCode(actual: string[], fragment: string, fileName: string): boolean {
  const matches = (expected: string[]) => expected.length > 0 &&
    actual.some((_, offset) => expected.every((token, index) => actual[offset + index] === token));
  if (matches(codeTokens(fragment, fileName))) return true;
  // A fragment can omit the dividend or the keyword before a condition.
  // Change only its context, never split a regex in the source into code.
  if (/^\s*\//.test(fragment)) return matches(codeTokens('0 ' + fragment, fileName).slice(1));
  if (/^\s*\(/.test(fragment) && fragment.includes('/')) {
    return matches(codeTokens('if ' + fragment, fileName).slice(1));
  }
  return false;
}

function codeState(root: string, paths?: string[]): CatalogState {
  if (!paths?.length) return 'inconnu';
  return paths.every((file) => locatedFile(root, file)) ? 'vrai' : 'faux';
}

function wiringState(root: string, byFile: Map<string, string[]>, checks?: Array<{ file: string; contains: string }>): CatalogState {
  if (!checks?.length) return 'inconnu';
  for (const check of checks) {
    if (!check.file || !check.contains) return 'inconnu';
    const file = locatedFile(root, check.file);
    if (!file) return 'faux';
    if (!containsCode(fileTokens(file, byFile), check.contains, file)) return 'faux';
  }
  return 'vrai';
}

function isRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/i.test(value);
}

function readProofTrace(root: string, artifact: unknown): Buffer | null {
  if (typeof artifact !== 'string'
    || !(artifact.startsWith('docs/preuves/') || artifact.startsWith('tests/integration/'))) return null;
  const file = locatedFile(root, artifact);
  if (!file) return null;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    const trace = readFileSync(file);
    return trace.length ? trace : null;
  } catch { return null; }
}

/**
 * Why the trace of a proof does not attest it, or null when it does:
 * - `non-montré`: the trace no longer matches its digest or the excerpts are malformed;
 * - `sans-empreinte`: no digest binds the proof to its trace;
 * - `sans-effet`: neither `observed` nor the summary names an effect to read again.
 * The last two are not verified: their state stays unknown and nothing of
 * them is published (manifests written by hand before the import recipe).
 */
type RereadProblem = 'non-montré' | 'sans-empreinte' | 'sans-effet';

function rereadProblem(content: Buffer, proof: Partial<CatalogProof>): RereadProblem | null {
  if (proof.artifactSha256 === undefined) return 'sans-empreinte';
  if (typeof proof.artifactSha256 !== 'string'
    || createHash('sha256').update(content).digest('hex') !== proof.artifactSha256.toLowerCase()) return 'non-montré';
  if (proof.observed !== undefined && (!Array.isArray(proof.observed) || proof.observed.length === 0
    || !proof.observed.every((excerpt) => typeof excerpt === 'string' && excerpt.trim().length > 0))) return 'non-montré';
  // Same rule and reader as the import recipe (proof-qualification.ts): an importable candidate is read identically here.
  const effects = effectsToReread(typeof proof.summary === 'string' ? proof.summary : '', proof.observed);
  return effects.length === 0 ? 'sans-effet' : null;
}

/**
 * What the catalogue shows of a kept proof: the canonical wording of the
 * effects read again in its trace. Its free summary may claim more than the
 * trace shows, so it is never published.
 */
function published(proof: CatalogProof): CatalogProof {
  return { ...proof, summary: canonicalSummary(effectsToReread(proof.summary, proof.observed)) };
}

function sourceDigest(root: string, feature: FeatureDefinition, legacy = false): string | null {
  const paths = [...new Set([
    ...(legacy ? ['docs/catalog/inventory.json'] : []),
    ...(feature.codePaths ?? []),
    ...(feature.entrypoint?.checks.map((check) => check.file) ?? []),
  ])].sort();
  if (!feature.codePaths?.length || !feature.entrypoint?.checks.length) return null;
  const digest = createHash('sha256');
  if (!legacy) {
    // Bind the proof to this feature's structural declaration, not every
    // editorial entry in the inventory. The marker separates it from v1.
    digest.update('catalog-feature-v2\0').update(JSON.stringify({
      codePaths: feature.codePaths,
      entrypoint: feature.entrypoint,
    })).update('\0');
  }
  for (const relative of paths) {
    const file = locatedFile(root, relative);
    if (!file) return null;
    digest.update(relative).update('\0').update(readFileSync(file)).update('\0');
  }
  return digest.digest('hex');
}

/** Digest to record after a real execution of one curated feature. */
export function currentCatalogSourceDigest(root: string, featureId: string): string | null {
  const absoluteRoot = path.resolve(root);
  const inventory = JSON.parse(readFileSync(path.join(absoluteRoot, 'docs/catalog/inventory.json'), 'utf8')) as Inventory;
  const feature = inventory.features.find((item) => item.id === featureId);
  return feature ? sourceDigest(absoluteRoot, feature) : null;
}

interface ProofIndex {
  proofs: Map<string, CatalogProof[]>;
  /** Where each kept proof of a feature was read (`docs/preuves/<fichier>` or `inventaire:<id>`). */
  origins: Map<string, string[]>;
  /** Features with a well-formed proof left aside because nothing binds it to its trace or no effect can be read again. */
  unverified: Set<string>;
}

function proofsByFeature(root: string, inventory: Inventory, warnings: string[]): ProofIndex {
  const result = new Map<string, CatalogProof[]>();
  const origins = new Map<string, string[]>();
  const unverified = new Set<string>();
  const add = (id: string, candidate: unknown, origin: string): void => {
    const partial = candidate && typeof candidate === 'object' ? candidate as Partial<CatalogProof> : {};
    const trace = readProofTrace(root, partial.artifact);
    const reread = trace ? rereadProblem(trace, partial) : null;
    const traceMismatch = `Preuve ignorée (${origin}) : la trace ne montre pas l’effet déclaré ou ne correspond plus à son empreinte.`;
    if (reread === 'non-montré') {
      warnings.push(traceMismatch);
      return;
    }
    if (proofSchemaProblems(candidate).length > 0 || !trace) {
      warnings.push(`Preuve ignorée (${origin}) : schéma, date, révision ou trace invalide.`);
      return;
    }
    // Same schema as the import recipe (proof-rules.ts): a well-formed proof whose trace is not bound to it is not verified.
    if (reread) {
      warnings.push(`Preuve non vérifiée (${origin}) : ${reread === 'sans-empreinte' ? 'sans empreinte d’artefact' : 'aucun effet à relire'}, `
        + 'à requalifier par l’importeur.');
      unverified.add(id);
      return;
    }
    const proof = candidate as CatalogProof;
    // A path that was not attempted, whose trace states the other result or does not establish the result of its run,
    // is neither a success nor a failure: the state stays unknown.
    const content = trace.toString('utf8');
    const problem = pathResultProblem(proof.summary, proof.result, content);
    if (problem) {
      warnings.push(problem.kind === 'contredit'
        ? `Preuve ignorée (${origin}) : résultat contredit par la trace, à garder inconnu.`
        : problem.kind === 'non-établi'
          ? `Preuve ignorée (${origin}) : résultat du parcours non établi par la trace, à garder inconnu.`
          : `Preuve ignorée (${origin}) : cas non tenté, à garder inconnu.`);
      return;
    }
    if (!traceShowsEffects(content, effectsToReread(proof.summary, proof.observed))) {
      warnings.push(traceMismatch);
      return;
    }
    const list = result.get(id) ?? [];
    list.push(published(proof));
    result.set(id, list);
    origins.set(id, [...(origins.get(id) ?? []), origin]);
  };
  for (const feature of inventory.features) {
    for (const candidate of feature.proofs ?? []) add(feature.id, candidate, `inventaire:${feature.id}`);
  }
  const directory = path.join(root, 'docs/preuves');
  if (existsSync(directory)) {
    for (const name of readdirSync(directory).filter((item) => item.endsWith('.json')).sort()) {
      try {
        const record = JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as { schemaVersion?: number; featureId?: string };
        if (record.schemaVersion !== 1 || typeof record.featureId !== 'string') throw new Error('schema');
        add(record.featureId, record, `docs/preuves/${name}`);
      } catch {
        warnings.push(`Preuve ignorée (docs/preuves/${name}) : JSON ou schéma invalide.`);
      }
    }
  }
  for (const proofs of result.values()) proofs.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return { proofs: result, origins, unverified };
}

const DISCOVERY_SOURCES = [
  ['cli', 'src/index.ts'],
  ['tool', 'src/tools/metadata.ts'],
] as const;

/** Commands and tools found in the code but absent from the inventory: the catalogue shows them as `<kind>:<name>`. */
function discoveredEntries(root: string, inventory: Inventory, byFile = new Map<string, string[]>()): Array<{ kind: 'cli' | 'tool'; name: string; id: string }> {
  const declared = new Set(inventory.features.flatMap((feature) => [feature.id, feature.discoveryKey ?? '']));
  const entries: Array<{ kind: 'cli' | 'tool'; name: string; id: string }> = [];
  for (const [kind, file] of DISCOVERY_SOURCES) {
    for (const name of discoveredNames(root, file, kind, byFile)) {
      const id = `${kind}:${name}`;
      if (!declared.has(id) && !declared.has(name)) entries.push({ kind, name, id });
    }
  }
  return entries;
}

function readInventory(root: string): Inventory {
  const inventory = JSON.parse(readFileSync(path.join(root, 'docs/catalog/inventory.json'), 'utf8')) as Inventory;
  if (inventory.schemaVersion !== 1 || !Array.isArray(inventory.features)) throw new Error('Inventaire du catalogue invalide.');
  return inventory;
}

/**
 * Identifiers of the entries the catalogue shows (curated, then discovered):
 * a proof filed under any other identifier is ignored with a warning, so the
 * import recipe refuses it.
 */
export function catalogFeatureIds(root: string): Set<string> {
  const absoluteRoot = path.resolve(root);
  const inventory = readInventory(absoluteRoot);
  return new Set([...inventory.features.map((feature) => feature.id), ...discoveredEntries(absoluteRoot, inventory).map((entry) => entry.id)]);
}

function versionOrder(left: string, right: string): number | null {
  const parse = (value: string): number[] | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
    return match ? match.slice(1).map(Number) : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? 1 : -1;
  return 0;
}

export function buildCatalog(options: CatalogOptions): CatalogStatus {
  const root = path.resolve(options.root);
  const inventory = readInventory(root);
  const warnings: string[] = [];
  const { proofs, origins, unverified } = proofsByFeature(root, inventory, warnings);
  const revision = isRevision(options.revision) ? options.revision : null;
  const installed = options.installed?.confirmed === true ? options.installed.version : null;
  const byFile = new Map<string, string[]>();
  const features = inventory.features.map((feature): CatalogFeature => {
    const reasons: string[] = [];
    const coded = codeState(root, feature.codePaths);
    const wired = wiringState(root, byFile, feature.entrypoint?.checks);
    const evidence = proofs.get(feature.id) ?? [];
    const latestEvidence = evidence[0] ?? null;
    const lastProof = evidence.find((item) => item.result === 'passed') ?? null;
    let testedInSituation: CatalogState = 'inconnu';
    const matchesSource = latestEvidence?.sourceDigest
      ? latestEvidence.sourceDigest === sourceDigest(root, feature)
        || latestEvidence.sourceDigest === sourceDigest(root, feature, true)
      : !!(latestEvidence && revision && latestEvidence.revision === revision);
    if (latestEvidence && matchesSource) {
      testedInSituation = latestEvidence.result === 'passed' ? 'vrai' : 'faux';
    } else if (latestEvidence) reasons.push(STALE_PROOF_REASON);
    let deployed: CatalogState = installed ? coded : 'inconnu';
    if (installed && feature.introducedIn) {
      const order = versionOrder(installed, feature.introducedIn);
      if (order !== null) deployed = order < 0 || coded === 'faux' ? 'faux' : coded;
      else deployed = 'inconnu';
    }
    if (!feature.codePaths?.length) reasons.push('Aucun chemin de code déclaré.');
    if (!feature.entrypoint?.checks.length) reasons.push('Aucun point d’entrée déclaré.');
    if (!latestEvidence) reasons.push('Aucune preuve d’exécution valide.');
    if (testedInSituation === 'faux' && latestEvidence) reasons.push(`Échec observé : ${latestEvidence.summary}`);
    if (testedInSituation !== 'vrai' && feature.verificationLimit) reasons.push(feature.verificationLimit);
    if (!latestEvidence && unverified.has(feature.id)) reasons.push(UNVERIFIED_PROOF_REASON);
    if (!installed) reasons.push('Version installée non confirmée.');
    return { id: feature.id, title: feature.title, domain: feature.domain ?? null,
      benefit: feature.benefit ?? null, entryKind: feature.entrypoint?.kind ?? null,
      states: { coded, wired, testedInSituation, deployed }, lastProof, latestEvidence, reasons };
  });
  for (const { kind, name, id } of discoveredEntries(root, inventory, byFile)) {
    const evidence = proofs.get(id) ?? [];
    const latestEvidence = evidence[0] ?? null;
    const lastProof = evidence.find((item) => item.result === 'passed') ?? null;
    const testedInSituation: CatalogState = latestEvidence && revision && latestEvidence.revision === revision
      ? latestEvidence.result === 'passed' ? 'vrai' : 'faux' : 'inconnu';
    features.push({
      id, title: `${kind === 'cli' ? 'Commande' : 'Outil'} ${name}`,
      domain: null, benefit: null, entryKind: kind,
      states: { coded: 'inconnu', wired: kind === 'cli' ? 'vrai' : 'inconnu', testedInSituation,
        deployed: installed && kind === 'cli' ? 'vrai' : 'inconnu' },
      lastProof, latestEvidence,
      reasons: [
        kind === 'cli'
          ? 'Entrée CLI détectée ; implémentation non suivie dans l’inventaire.'
          : 'Métadonnée d’outil détectée ; définition et exécuteur non vérifiés.',
        ...(!latestEvidence && unverified.has(id) ? [UNVERIFIED_PROOF_REASON] : []),
      ],
    });
  }
  // A proof filed under an identifier the catalogue does not show (a typo, a removed command) is not dropped silently.
  const shown = new Set(features.map((feature) => feature.id));
  for (const [id, places] of origins) {
    if (shown.has(id)) continue;
    for (const origin of places) warnings.push(`Preuve ignorée (${origin}) : fonctionnalité inconnue du catalogue « ${id} ».`);
  }
  return { schemaVersion: 1, generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    sourceRevision: revision, installedVersion: installed, features, warnings };
}

function escaped(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderCatalogMarkdown(catalog: CatalogStatus): string {
  const lines = [
    '# État des fonctionnalités', '',
    `Révision source : ${catalog.sourceRevision ?? 'inconnue'}  `,
    `Version installée confirmée : ${catalog.installedVersion ?? 'inconnue'}`, '',
    '| Fonctionnalité | Domaine | CODÉE | RACCORDÉE | TESTÉE EN SITUATION | DÉPLOYÉE | Dernière preuve de fonctionnement | Limite de vérification |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const feature of catalog.features) {
    const proof = feature.lastProof;
    const proofText = proof ? `${proof.date} · ${proof.revision} · ${proof.artifact}` : 'inconnue';
    lines.push(`| ${escaped(feature.title)} | ${escaped(feature.domain ?? '—')} | ${feature.states.coded} | ${feature.states.wired} | ${feature.states.testedInSituation} | ${feature.states.deployed} | ${escaped(proofText)} | ${escaped(feature.reasons.find((reason) => reason !== 'Aucune preuve d’exécution valide.' && reason !== 'Version installée non confirmée.') ?? '—')} |`);
  }
  if (catalog.warnings.length) lines.push('', '## Preuves ignorées', '', ...catalog.warnings.map((warning) => `- ${warning}`));
  return `${lines.join('\n')}\n`;
}
