/**
 * Associative reverie at rest — draws pairs of weakly connected memories or
 * Collective Knowledge Graph (CKG) nodes that share at least one concept,
 * formulates a grounded association citing both source IDs, filters out any
 * invented claim through a lexical anti-invention guard, and stages accepted
 * leads into `.codebuddy/companion/reverie-leads.json` (never auto-promoted
 * into persistent memory or lessons).
 *
 * Gated behind `CODEBUDDY_DREAM_REVERIE=true` (or alias `CODEBUDDY_DREAM_ASSOCIATE=true`),
 * default OFF (byte-identical when unset).
 *
 * @module sensory/reverie
 */

import { getSessionLlmRoute } from '../providers/session-llm-route.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveModelRole, type ModelRole } from '../config/model-role-resolver.js';
import { readJsonAtomic, writeJsonAtomic } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import type { DreamSummary } from './dreaming.js';

export interface ReverieSource {
  /** Stable identifier of the CKG node or persistent memory entry. */
  id: string;
  /** Content of the memory or node. */
  text: string;
  /** Origin store ('ckg' | 'memory'). */
  origin?: 'ckg' | 'memory';
  /** Optional explicit concepts/tags attached to the source. */
  concepts?: string[];
  /** Optional IDs of nodes already directly linked to this source in the CKG. */
  linkedIds?: string[];
}

export interface ReveriePair {
  sourceA: ReverieSource;
  sourceB: ReverieSource;
  sharedConcept: string;
  sharedConcepts: string[];
  /** Jaccard overlap of concepts in (0, maxSimilarity]. */
  similarity: number;
}

export interface ReverieAssociationCandidate {
  sourceIds: readonly string[];
  sharedConcept: string;
  lead: string;
}

export interface ReverieValidationResult {
  valid: boolean;
  reason?:
    | 'missing_sources'
    | 'duplicate_source'
    | 'unknown_source'
    | 'missing_shared_concept'
    | 'empty_lead'
    | 'ungrounded_claim';
  ungroundedTerms?: string[];
}

export interface ReverieLeadEntry {
  id: string;
  createdAt: number;
  sourceIds: [string, string];
  sharedConcept: string;
  lead: string;
  status: 'pending';
  model?: string;
  provider?: string;
  role?: ModelRole;
}

export interface ReverieRejectedEntry {
  sourceIds: string[];
  sharedConcept: string;
  lead: string;
  reason: NonNullable<ReverieValidationResult['reason']>;
  ungroundedTerms?: string[];
}

export interface ReverieStagingStore {
  version: 1;
  updatedAt: number;
  leads: ReverieLeadEntry[];
}

export interface ReverieLlmRequest {
  model: string;
  provider: string;
  role: ModelRole;
  sourceA: ReverieSource;
  sourceB: ReverieSource;
  sharedConcept: string;
  prompt: string;
}

export interface ReverieLlmResponse {
  lead: string;
  costUsd?: number;
}

export type ReverieLlmProvider = (
  request: ReverieLlmRequest,
) => Promise<ReverieLlmResponse | string | null>;

export interface CkgLike {
  recall: (
    query: string,
    opts?: { limit?: number },
  ) => Array<{
    id: string;
    text: string;
    name: string;
    relations: Array<{ predicate?: string; target: string }>;
  }>;
}

export interface MemoryManagerLike {
  listMemories: (
    scope: 'project' | 'user',
  ) => Array<{ key: string; value: string; tags?: string[] }>;
}

export interface ReverieOptions {
  cwd?: string;
  now?: number;
  /** Injectable seed for deterministic pair drawing in tests. */
  seed?: number | string;
  /** Optional custom PRNG returning floats in [0, 1). */
  rng?: () => number;
  /** Explicit sources (tests); defaults to reading CKG + persistent memory. */
  sources?: readonly ReverieSource[];
  ckg?: CkgLike;
  memoryManager?: MemoryManagerLike;
  /** Ceiling on associations kept per dream pass (default 3). */
  maxAssociations?: number;
  /** Cost ceiling in USD per dream pass (default 0 => zero LLM calls). */
  maxCostUsd?: number;
  /** Maximum Jaccard concept overlap to qualify as "weakly connected" (default 0.65). */
  maxSimilarity?: number;
  /** Model role resolved via `resolveModelRole` when maxCostUsd > 0 (default 'fast'). */
  role?: ModelRole;
  env?: NodeJS.ProcessEnv;
  /** Injectable LLM provider (tests / custom transport). */
  llmProvider?: ReverieLlmProvider;
  /** Override path for the pending reverie leads JSON file. */
  stagingPath?: string;
}

export interface ReverieRunResult {
  at: number;
  pairsConsidered: number;
  accepted: ReverieLeadEntry[];
  rejected: ReverieRejectedEntry[];
  llmCalls: number;
  spentCostUsd: number;
  stagingPath: string;
}

const DEFAULT_MAX_ASSOCIATIONS = 3;
const DEFAULT_MAX_COST_USD = 0;
const DEFAULT_MAX_SIMILARITY = 0.65;
const DEFAULT_MAX_REST_LOAD = 2.0;
const MAX_STAGED_LEADS = 50;

const REVERIE_STOP_WORDS = new Set([
  'alors',
  'apres',
  'assez',
  'aucun',
  'aucune',
  'auquel',
  'aussi',
  'autre',
  'autres',
  'avant',
  'avec',
  'avoir',
  'cela',
  'celle',
  'celles',
  'celui',
  'cependant',
  'certain',
  'certaine',
  'certaines',
  'certains',
  'cette',
  'chaque',
  'comme',
  'comment',
  'contre',
  'dans',
  'depuis',
  'deux',
  'doit',
  'donc',
  'dont',
  'elle',
  'elles',
  'encore',
  'entre',
  'environs',
  'etait',
  'etant',
  'etaient',
  'ete',
  'etre',
  'face',
  'faire',
  'fait',
  'fois',
  'hors',
  'leur',
  'leurs',
  'lors',
  'lorsque',
  'mais',
  'meme',
  'memes',
  'moins',
  'notre',
  'nous',
  'ou',
  'parce',
  'parmi',
  'endant',
  'pendant',
  'peut',
  'plus',
  'plusieurs',
  'pour',
  'pourcent',
  'pourquoi',
  'pres',
  'puis',
  'quand',
  'quel',
  'quelle',
  'quelles',
  'quels',
  'quelque',
  'quelques',
  'sans',
  'sauf',
  'selon',
  'sera',
  'seront',
  'sont',
  'sous',
  'suis',
  'tandis',
  'tant',
  'toute',
  'toutes',
  'tous',
  'tout',
  'tres',
  'trois',
  'uniquement',
  'vers',
  'voici',
  'voila',
  'votre',
  'vous',
  'automatiquement',
  'degres',
  'from',
  'into',
  'more',
  'only',
  'over',
  'some',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'very',
  'when',
  'Where',
  'which',
  'while',
  'with',
]);

/** Neutral meta-words allowed in an association sentence to connect the two sources. */
const REVERIE_CONNECTOR_WORDS = new Set([
  'piste',
  'pistes',
  'rapprocher',
  'relier',
  'associer',
  'croiser',
  'combiner',
  'comparer',
  'observer',
  'verifier',
  'articuler',
  'coordonner',
  'synchroniser',
  'autour',
  'concept',
  'commun',
  'source',
  'sources',
  'souvenir',
  'souvenirs',
  'idee',
  'lien',
  'entre',
  'selon',
  'avec',
  'dans',
  'pour',
  'vers',
  'quand',
  'sous',
  'face',
]);

/**
 * Check whether associative reverie during dreaming is enabled.
 * Default is strictly OFF (false) when unset.
 */
export function isReverieEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.CODEBUDDY_DREAM_REVERIE === 'true' ||
    env.CODEBUDDY_DREAM_ASSOCIATE === 'true'
  );
}

/**
 * Determine whether a consolidated dream window represents a calm rest period
 * (no active human speech or person entry, and system load within rest bounds).
 */
export function isDreamWindowAtRest(
  summary: DreamSummary,
  maxRestLoad = DEFAULT_MAX_REST_LOAD,
): boolean {
  for (const kind of Object.keys(summary.byKind)) {
    if (
      kind.startsWith('audio/speech') ||
      kind === 'vision/person_entered' ||
      kind === 'vision/face_recognized'
    ) {
      return false;
    }
  }
  if (typeof summary.avgLoad === 'number' && Number.isFinite(summary.avgLoad)) {
    if (summary.avgLoad > maxRestLoad) return false;
  }
  return true;
}

/**
 * Create a deterministic Mulberry32 PRNG from a numeric or string seed.
 */
export function createSeededRng(seed: number | string = 1): () => number {
  const seedStr = `reverie:${String(seed)}`;
  let hash = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    hash ^= seedStr.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // MurmurHash3 32-bit avalanche finalizer so adjacent integer seeds (1, 2, 3...) diverge immediately
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  let state = hash >>> 0 || 0x9e3779b9;

  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizeReverieText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[’'`_-]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function singularStem(word: string): string {
  if (word.length >= 5 && (word.endsWith('s') || word.endsWith('x'))) {
    return word.slice(0, -1);
  }
  return word;
}

export function extractSourceConcepts(source: ReverieSource): string[] {
  const out = new Set<string>();
  for (const explicit of source.concepts ?? []) {
    for (const token of normalizeReverieText(explicit).split(' ')) {
      if (token.length >= 4 && !/^\d+$/.test(token) && !REVERIE_STOP_WORDS.has(token)) {
        out.add(singularStem(token));
      }
    }
  }
  for (const token of normalizeReverieText(source.text).split(' ')) {
    if (token.length >= 4 && !/^\d+$/.test(token) && !REVERIE_STOP_WORDS.has(token)) {
      out.add(singularStem(token));
    }
  }
  return [...out].sort();
}

function areDirectlyLinked(a: ReverieSource, b: ReverieSource): boolean {
  if (a.linkedIds?.includes(b.id)) return true;
  if (b.linkedIds?.includes(a.id)) return true;
  return false;
}

/**
 * Draw pairs of sources that are weakly connected (not directly linked in CKG
 * and Jaccard concept similarity <= maxSimilarity) yet share at least one concept.
 */
export function selectReveriePairs(
  sources: readonly ReverieSource[],
  options: {
    seed?: number | string;
    rng?: () => number;
    maxPairs?: number;
    maxSimilarity?: number;
  } = {},
): ReveriePair[] {
  const maxPairs = Math.max(0, options.maxPairs ?? DEFAULT_MAX_ASSOCIATIONS);
  if (maxPairs === 0 || sources.length < 2) return [];
  const maxSimilarity = options.maxSimilarity ?? DEFAULT_MAX_SIMILARITY;
  const rng = options.rng ?? createSeededRng(options.seed ?? 1);

  const orderedSources = [...sources].sort((a, b) => a.id.localeCompare(b.id));
  const conceptsById = new Map<string, Set<string>>();
  for (const source of orderedSources) {
    conceptsById.set(source.id, new Set(extractSourceConcepts(source)));
  }

  const candidates: ReveriePair[] = [];
  for (let i = 0; i < orderedSources.length; i++) {
    const sourceA = orderedSources[i]!;
    const conceptsA = conceptsById.get(sourceA.id)!;
    if (conceptsA.size === 0) continue;

    for (let j = i + 1; j < orderedSources.length; j++) {
      const sourceB = orderedSources[j]!;
      if (sourceA.id === sourceB.id) continue;
      if (areDirectlyLinked(sourceA, sourceB)) continue;
      if (normalizeReverieText(sourceA.text) === normalizeReverieText(sourceB.text)) continue;

      const conceptsB = conceptsById.get(sourceB.id)!;
      if (conceptsB.size === 0) continue;

      const sharedConcepts = [...conceptsA].filter((c) => conceptsB.has(c)).sort();
      if (sharedConcepts.length === 0) continue;

      const unionSize = new Set([...conceptsA, ...conceptsB]).size;
      const similarity = unionSize > 0 ? sharedConcepts.length / unionSize : 1;
      if (similarity <= 0 || similarity > maxSimilarity) continue;

      const conceptIndex =
        sharedConcepts.length === 1 ? 0 : Math.floor(rng() * sharedConcepts.length);
      const sharedConcept = sharedConcepts[conceptIndex] ?? sharedConcepts[0]!;

      candidates.push({
        sourceA,
        sourceB,
        sharedConcept,
        sharedConcepts,
        similarity,
      });
    }
  }

  // Deterministic Fisher-Yates shuffle using the injected RNG
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = candidates[i]!;
    candidates[i] = candidates[j]!;
    candidates[j] = tmp;
  }

  return candidates.slice(0, maxPairs);
}

/**
 * Build a deterministic, 100% source-grounded lead sentence when no LLM is called.
 */
export function buildDeterministicReverieLead(
  sourceA: ReverieSource,
  sourceB: ReverieSource,
  sharedConcept: string,
): string {
  const normConcept = singularStem(normalizeReverieText(sharedConcept));
  const termsA = extractSourceConcepts(sourceA)
    .filter((t) => t !== normConcept)
    .slice(0, 3);
  const termsB = extractSourceConcepts(sourceB)
    .filter((t) => t !== normConcept && !termsA.includes(t))
    .slice(0, 3);
  const partA = termsA.length > 0 ? termsA.join(' ') : sharedConcept;
  const partB = termsB.length > 0 ? termsB.join(' ') : sharedConcept;
  return `Piste [${sourceA.id}, ${sourceB.id}] (${sharedConcept}) : rapprocher ${partA} et ${partB}.`;
}

function extractNumbers(text: string): string[] {
  const matches = text.toLowerCase().match(/\d+/g);
  return matches ? [...new Set(matches)] : [];
}

/**
 * Anti-invention guard:
 * 1. Rejects any association that does not cite two distinct existing sources.
 * 2. Verifies the shared concept belongs to both sources.
 * 3. Rejects any association whose lead sentence affirms a keyword or number
 *    absent from both cited sources.
 */
export function validateReverieAssociation(
  candidate: ReverieAssociationCandidate,
  sources: ReadonlyMap<string, ReverieSource> | readonly ReverieSource[],
): ReverieValidationResult {
  const sourceMap: ReadonlyMap<string, ReverieSource> =
    sources instanceof Map
      ? sources
      : new Map((sources as readonly ReverieSource[]).map((s) => [s.id, s]));

  if (!Array.isArray(candidate.sourceIds) || candidate.sourceIds.length !== 2) {
    return { valid: false, reason: 'missing_sources' };
  }
  const idA = (candidate.sourceIds[0] ?? '').trim();
  const idB = (candidate.sourceIds[1] ?? '').trim();
  if (!idA || !idB) {
    return { valid: false, reason: 'missing_sources' };
  }
  if (idA === idB) {
    return { valid: false, reason: 'duplicate_source' };
  }

  const sourceA = sourceMap.get(idA);
  const sourceB = sourceMap.get(idB);
  if (!sourceA || !sourceB) {
    return { valid: false, reason: 'unknown_source' };
  }

  const conceptNorm = singularStem(normalizeReverieText(candidate.sharedConcept ?? ''));
  const conceptsA = new Set(extractSourceConcepts(sourceA));
  const conceptsB = new Set(extractSourceConcepts(sourceB));
  if (!conceptNorm || !conceptsA.has(conceptNorm) || !conceptsB.has(conceptNorm)) {
    return { valid: false, reason: 'missing_shared_concept' };
  }

  const rawLead = (candidate.lead ?? '').trim();
  if (!rawLead) {
    return { valid: false, reason: 'empty_lead' };
  }

  // Strip the cited source identifiers before extracting factual claims from the lead
  const strippedLead = rawLead.split(idA).join(' ').split(idB).join(' ');

  const sourceCorpusText = `${sourceA.text} ${(sourceA.concepts ?? []).join(' ')} ${sourceB.text} ${(sourceB.concepts ?? []).join(' ')} ${candidate.sharedConcept}`;
  const allowedWords = new Set<string>();
  for (const token of normalizeReverieText(sourceCorpusText).split(' ')) {
    if (token.length >= 3) {
      allowedWords.add(token);
      allowedWords.add(singularStem(token));
    }
  }
  const allowedNumbers = new Set<string>([
    ...extractNumbers(sourceA.text),
    ...extractNumbers(sourceB.text),
    ...extractNumbers(candidate.sharedConcept),
  ]);

  const ungroundedTerms: string[] = [];

  for (const num of extractNumbers(strippedLead)) {
    if (!allowedNumbers.has(num)) {
      ungroundedTerms.push(num);
    }
  }

  const leadTokens = normalizeReverieText(strippedLead)
    .split(' ')
    .filter((t) => t.length >= 4 && !/^\d+$/.test(t));

  let groundedContentCount = 0;
  for (const token of leadTokens) {
    if (REVERIE_STOP_WORDS.has(token) || REVERIE_CONNECTOR_WORDS.has(token)) {
      continue;
    }
    const stem = singularStem(token);
    if (allowedWords.has(token) || allowedWords.has(stem)) {
      groundedContentCount += 1;
    } else {
      ungroundedTerms.push(token);
    }
  }

  if (ungroundedTerms.length > 0) {
    return {
      valid: false,
      reason: 'ungrounded_claim',
      ungroundedTerms: [...new Set(ungroundedTerms)],
    };
  }

  if (groundedContentCount < 2) {
    return { valid: false, reason: 'empty_lead' };
  }

  return { valid: true };
}

export function defaultReverieStagingPath(cwd = process.cwd()): string {
  return path.join(cwd, '.codebuddy', 'companion', 'reverie-leads.json');
}

function isValidStagingStore(value: unknown): value is ReverieStagingStore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.version === 1 && Array.isArray(record.leads);
}

/**
 * Read pending reverie leads from the staging store.
 */
export async function readReverieLeads(
  cwd = process.cwd(),
  stagingPath?: string,
): Promise<ReverieLeadEntry[]> {
  const target = stagingPath ?? defaultReverieStagingPath(cwd);
  const store = await readJsonAtomic<ReverieStagingStore>(
    target,
    { version: 1, updatedAt: 0, leads: [] },
    { mode: 0o600, isValid: isValidStagingStore },
  );
  return store.leads;
}

async function collectDefaultSources(options: ReverieOptions): Promise<ReverieSource[]> {
  const out: ReverieSource[] = [];
  const seen = new Set<string>();

  try {
    const ckg =
      options.ckg ??
      (await import('../memory/collective-knowledge-graph.js')).getCollectiveKnowledgeGraph();
    const entities = ckg.recall('', { limit: 200 });
    for (const entity of entities) {
      if (!entity.id || !entity.text || seen.has(entity.id)) continue;
      seen.add(entity.id);
      const linkedIds: string[] = [];
      const concepts: string[] = [];
      for (const rel of entity.relations ?? []) {
        if (rel.target.startsWith('concept:')) {
          concepts.push(rel.target.split(':').slice(2).join(':'));
        } else {
          linkedIds.push(rel.target);
        }
      }
      out.push({
        id: entity.id,
        text: entity.text,
        origin: 'ckg',
        ...(concepts.length > 0 ? { concepts } : {}),
        ...(linkedIds.length > 0 ? { linkedIds } : {}),
      });
    }
  } catch (err) {
    logger.debug(
      `[reverie] CKG sources unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    let manager = options.memoryManager;
    if (!manager) {
      const { getMemoryManager } = await import('../memory/persistent-memory.js');
      const instance = getMemoryManager();
      await instance.initialize();
      manager = instance;
    }
    for (const scope of ['project', 'user'] as const) {
      for (const entry of manager.listMemories(scope)) {
        if (!entry.key || !entry.value) continue;
        if (entry.key === 'dream:recent' || entry.key === 'episode:recent') continue;
        const id = `memory:${scope}:${entry.key}`;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          text: entry.value,
          origin: 'memory',
          ...(entry.tags && entry.tags.length > 0 ? { concepts: [...entry.tags] } : {}),
        });
      }
    }
  } catch (err) {
    logger.debug(
      `[reverie] persistent memory sources unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return out;
}

function buildReveriePrompt(
  sourceA: ReverieSource,
  sourceB: ReverieSource,
  sharedConcept: string,
): string {
  return [
    'Tu es le module de rêverie associative au repos.',
    'Rapproche ces deux sources autour de leur concept commun en UNE phrase courte.',
    'Règle absolue : cite les deux identifiants et n utilise QUE des mots et faits présents dans les deux sources (aucune invention).',
    `Source 1 [${sourceA.id}] : ${sourceA.text}`,
    `Source 2 [${sourceB.id}] : ${sourceB.text}`,
    `Concept commun : ${sharedConcept}`,
  ].join('\n');
}

function parseCeilingNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function defaultReverieLlmProvider(
  req: ReverieLlmRequest,
): Promise<ReverieLlmResponse | null> {
  try {
    const { resolveCommandProvider } = await import(
      '../commands/llm-provider-resolution.js'
    );
    const route = getSessionLlmRoute();
    const active = route ?? (await import('../utils/configured-provider.js')).detectConfiguredProvider();
    // A route may name no provider: its address then says which one it is.
    const activeProvider = route
      ? (await import('../providers/auxiliary-llm.js')).sessionRouteAsRuntime(route).provider
      : active?.provider;
    const resolved = active && activeProvider === req.provider
      ? { ...active, model: req.model }
      : resolveCommandProvider({ explicitModel: req.model });
    if (!resolved || ('providerLabel' in resolved && resolved.providerLabel !== req.provider)) return null;
    const { CodeBuddyClient } = await import('../codebuddy/client.js');
    const { getModelPricing } = await import('../config/model-pricing.js');
    const client = new CodeBuddyClient(
      resolved.apiKey,
      resolved.model ?? req.model,
      resolved.baseURL,
      { enableFallbacks: false },
    );
    const completion = await client.chat([
      {
        role: 'system',
        content:
          'Tu produis une courte piste de rêverie associative citant les deux sources entre crochets et utilisant exclusivement les mots et faits présents dans ces sources.',
      },
      { role: 'user', content: req.prompt },
    ]);
    const lead = completion?.choices?.[0]?.message?.content?.trim() ?? '';
    const promptTokens = completion?.usage?.prompt_tokens ?? Math.ceil(req.prompt.length / 4);
    const completionTokens =
      completion?.usage?.completion_tokens ?? Math.ceil(lead.length / 4);
    const pricing = getModelPricing(resolved.model ?? req.model, promptTokens);
    const costUsd =
      (promptTokens / 1_000_000) * pricing.inputPerMillion +
      (completionTokens / 1_000_000) * pricing.outputPerMillion;
    return { lead, costUsd };
  } catch (err) {
    logger.debug(
      `[reverie] LLM provider unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Execute one associative reverie pass:
 * - draw weakly connected pairs sharing a concept (deterministic with `seed`),
 * - generate an association (via role-resolved LLM when `maxCostUsd > 0`, or deterministic at $0),
 * - validate through the anti-invention guard,
 * - atomically persist accepted leads into the pending staging file (never memory or lessons).
 */
export async function runReveriePass(options: ReverieOptions = {}): Promise<ReverieRunResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const cwd = options.cwd ?? process.cwd();
  const stagingPath = options.stagingPath ?? defaultReverieStagingPath(cwd);

  const maxAssociations = Math.max(
    0,
    Math.floor(
      options.maxAssociations ??
        parseCeilingNumber(
          env.CODEBUDDY_DREAM_REVERIE_MAX_ASSOCIATIONS,
          DEFAULT_MAX_ASSOCIATIONS,
        ),
    ),
  );
  const maxCostUsd = Math.max(
    0,
    options.maxCostUsd ??
      parseCeilingNumber(env.CODEBUDDY_DREAM_REVERIE_MAX_COST, DEFAULT_MAX_COST_USD),
  );

  const sources = options.sources
    ? [...options.sources]
    : await collectDefaultSources(options);
  const sourceMap = new Map(sources.map((s) => [s.id, s]));

  const pairs = selectReveriePairs(sources, {
    seed: options.seed ?? now,
    ...(options.rng ? { rng: options.rng } : {}),
    maxPairs: maxAssociations,
    ...(options.maxSimilarity !== undefined ? { maxSimilarity: options.maxSimilarity } : {}),
  });

  const accepted: ReverieLeadEntry[] = [];
  const rejected: ReverieRejectedEntry[] = [];
  let llmCalls = 0;
  let spentCostUsd = 0;

  const requestedRole = (options.role ??
    (env.CODEBUDDY_DREAM_REVERIE_ROLE as ModelRole | undefined) ??
    'fast') as ModelRole;

  for (const pair of pairs) {
    if (accepted.length >= maxAssociations) break;

    let candidateLead: string | null = null;
    let usedModel: string | undefined;
    let usedProvider: string | undefined;
    let usedRole: ModelRole | undefined;

    if (maxCostUsd > 0) {
      if (spentCostUsd >= maxCostUsd) {
        break;
      }
      const route = getSessionLlmRoute();
      const roleDecision = requestedRole === 'fast'
        ? (await import('../config/session-model.js')).fastSessionModel({ env }, route
          ? { provider: (await import('../providers/auxiliary-llm.js')).sessionRouteAsRuntime(route).provider,
            model: route.model, baseURL: route.baseURL, source: 'session' }
          : undefined)
        : resolveModelRole(requestedRole, { env });
      if (!roleDecision.model) break;
      usedModel = roleDecision.model;
      usedProvider = roleDecision.provider;
      usedRole = requestedRole;

      const providerFn = options.llmProvider ?? defaultReverieLlmProvider;
      const prompt = buildReveriePrompt(pair.sourceA, pair.sourceB, pair.sharedConcept);
      const response = await providerFn({
        model: roleDecision.model,
        provider: roleDecision.provider,
        role: requestedRole,
        sourceA: pair.sourceA,
        sourceB: pair.sourceB,
        sharedConcept: pair.sharedConcept,
        prompt,
      });
      llmCalls += 1;
      const callCost =
        typeof response === 'object' && response !== null && typeof response.costUsd === 'number'
          ? Math.max(0, response.costUsd)
          : 0;
      spentCostUsd += callCost;
      if (spentCostUsd > maxCostUsd) {
        break;
      }
      candidateLead =
        typeof response === 'string'
          ? response.trim()
          : (response?.lead ?? '').trim();
    } else if (maxCostUsd === 0) {
      candidateLead = buildDeterministicReverieLead(
        pair.sourceA,
        pair.sourceB,
        pair.sharedConcept,
      );
    }

    if (!candidateLead) continue;

    const sourceIds: [string, string] = [pair.sourceA.id, pair.sourceB.id];
    const validation = validateReverieAssociation(
      {
        sourceIds,
        sharedConcept: pair.sharedConcept,
        lead: candidateLead,
      },
      sourceMap,
    );

    if (!validation.valid) {
      rejected.push({
        sourceIds: [...sourceIds],
        sharedConcept: pair.sharedConcept,
        lead: candidateLead,
        reason: validation.reason ?? 'ungrounded_claim',
        ...(validation.ungroundedTerms ? { ungroundedTerms: validation.ungroundedTerms } : {}),
      });
      continue;
    }

    const idHash = createHash('sha256')
      .update(`${sourceIds[0]}|${sourceIds[1]}|${pair.sharedConcept}|${candidateLead}`)
      .digest('hex')
      .slice(0, 12);

    accepted.push({
      id: `rev_${idHash}`,
      createdAt: now,
      sourceIds,
      sharedConcept: pair.sharedConcept,
      lead: candidateLead,
      status: 'pending',
      ...(usedModel ? { model: usedModel } : {}),
      ...(usedProvider ? { provider: usedProvider } : {}),
      ...(usedRole ? { role: usedRole } : {}),
    });
  }

  if (accepted.length > 0) {
    try {
      const existing = await readReverieLeads(cwd, stagingPath);
      const byId = new Map<string, ReverieLeadEntry>();
      for (const item of existing) byId.set(item.id, item);
      for (const item of accepted) byId.set(item.id, item);
      const merged = [...byId.values()].slice(-MAX_STAGED_LEADS);
      await writeJsonAtomic<ReverieStagingStore>(
        stagingPath,
        {
          version: 1,
          updatedAt: now,
          leads: merged,
        },
        { mode: 0o600 },
      );
    } catch (err) {
      logger.warn(
        `[reverie] could not persist reverie leads: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    at: now,
    pairsConsidered: pairs.length,
    accepted,
    rejected,
    llmCalls,
    spentCostUsd,
    stagingPath,
  };
}

/**
 * Entry point invoked by `runDreamingPass` when `CODEBUDDY_DREAM_REVERIE=true`.
 * Runs only when the sensory window is at rest. Never throws.
 */
export async function runReverieFromDream(
  summary: DreamSummary,
  options: { cwd?: string; now?: number; reverieOptions?: ReverieOptions } = {},
): Promise<ReverieRunResult | null> {
  try {
    if (!isDreamWindowAtRest(summary)) {
      return null;
    }
    return await runReveriePass({
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.reverieOptions ?? {}),
    });
  } catch (err) {
    logger.warn(
      `[reverie] pass failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
