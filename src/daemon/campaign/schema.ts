import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalizeManifest } from '../../skills/skill-signing.js';

export const CAMPAIGN_ENV = 'CODEBUDDY_AUTONOMY_CAMPAIGN';
export function assertCampaignEnabled(): void {
  if (process.env[CAMPAIGN_ENV] !== 'true') throw new Error('CAMPAIGN_DISABLED');
}

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/);
const time = z.number().int().nonnegative();
export const RoleSchema = z.enum(['author', 'reviewer', 'second_reviewer', 'verifier', 'synthesis']);
export const StateSchema = z.enum([
  'queued', 'leased', 'running', 'awaiting_review', 'accepted',
  'retry_wait', 'blocked', 'failed', 'cancelled', 'interrupted',
]);
export type CampaignState = z.infer<typeof StateSchema>;
export const SourceRevisionSchema = z.object({
  repository: z.string().min(1),
  revision: revision.nullable(),
  origin: z.enum(['declared', 'historical-state', 'unknown']),
}).strict().refine(s => s.origin === 'unknown' ? s.revision === null : s.revision !== null);
export const ModelIdentitySchema = z.object({
  agent: z.string().min(1), provider: z.string().min(1),
  model: z.string().min(1), modelFamily: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
}).strict();

export const ArtifactSchema = z.object({
  id, attemptId: id.optional(), path: z.string().min(1), sha256: hash,
  bytes: z.number().int().nonnegative(),
  kind: z.enum(['manifest', 'state', 'report', 'log', 'candidate', 'legacy']),
}).strict();
export type Artifact = z.infer<typeof ArtifactSchema>;
export const AttemptSchema = z.object({
  attemptId: id, parentAttemptId: id.nullable(), role: RoleSchema,
  identity: ModelIdentitySchema, sourceRevision: SourceRevisionSchema,
  lease: z.object({ holder: z.string().min(1), token: z.number().int().positive() }).strict().nullable(),
  sessionId: z.string().nullable(), startedAt: time.nullable(), heartbeatAt: time.nullable(),
  endedAt: time.nullable(), deadlineAt: time.nullable(), costUsd: z.number().finite().nonnegative().nullable(),
  termination: z.enum(['completed', 'infra_failure', 'quota', 'quality_rejection', 'cancelled', 'interrupted', 'unknown']),
  verdict: z.enum(['pass', 'reject', 'unknown']).default('unknown'),
  candidateHash: hash.nullable(), artifacts: z.array(ArtifactSchema),
}).strict().refine(a => a.verdict === 'unknown'
  || (a.verdict === 'pass' ? a.termination === 'completed'
    : a.termination === 'completed' || a.termination === 'quality_rejection'), 'Quality verdict contradicts execution termination');
export type Attempt = z.infer<typeof AttemptSchema>;

export const LotManifestSchema = z.object({
  schemaVersion: z.literal(1), lotId: id, mission: z.string().min(1),
  sourceRevision: SourceRevisionSchema, allowedRoots: z.array(z.string()),
  prohibitions: z.array(z.string()), criteria: z.array(z.string()),
  roles: z.array(z.object({ role: RoleSchema, identity: ModelIdentitySchema }).strict()).min(1),
  reviewPolicy: z.object({ requiredRoles: z.array(z.enum(['reviewer', 'second_reviewer', 'verifier'])).min(1) }).strict(),
  budgets: z.object({ maxAttempts: z.number().int().positive(), maxCostUsd: z.number().finite().nonnegative().nullable(), deadlineAt: time.nullable() }).strict(),
}).strict();
export type LotManifest = z.infer<typeof LotManifestSchema>;
export const LotSchema = z.object({
  manifest: LotManifestSchema, manifestHash: hash,
  version: z.number().int().nonnegative(), state: StateSchema,
  verdict: z.enum(['pass', 'reject', 'unknown']), reason: z.string().nullable(),
  attempts: z.array(AttemptSchema), artifacts: z.array(ArtifactSchema),
}).strict();
export type Lot = z.infer<typeof LotSchema>;

export const CampaignManifestSchema = z.object({
  schemaVersion: z.literal(1), campaignId: id, sourceRevision: SourceRevisionSchema,
  lotManifestHashes: z.array(hash), mode: z.enum(['native', 'historical-observation']),
  historicalDigest: hash.nullable(),
}).strict();
export const LegacyFileSchema = z.object({ path: z.string().min(1), content: z.string(), sha256: hash }).strict();
export const CampaignSchema = z.object({
  manifest: CampaignManifestSchema, manifestHash: hash, lots: z.array(LotSchema),
  legacy: z.object({ sourceRoot: z.string(), files: z.array(LegacyFileSchema), warnings: z.array(z.string()) }).strict().nullable(),
}).strict();
export type Campaign = z.infer<typeof CampaignSchema>;

export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalizeManifest(value)).digest('hex');
}
export function bytesDigest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Parse on every ingress; hashes bind the frozen manifests, never mutable state. */
export function parseCampaign(value: unknown): Campaign {
  const c = CampaignSchema.parse(value);
  if (digest(c.manifest) !== c.manifestHash
    || c.lots.some(l => digest(l.manifest) !== l.manifestHash)
    || digest(c.manifest.lotManifestHashes) !== digest(c.lots.map(l => l.manifestHash))
    || new Set(c.lots.map(l => l.manifest.lotId)).size !== c.lots.length
    || c.legacy?.files.some(f => bytesDigest(f.content) !== f.sha256)
    || (c.manifest.mode === 'historical-observation'
      ? !c.legacy || digest(c.legacy) !== c.manifest.historicalDigest
      : c.legacy !== null || c.manifest.historicalDigest !== null)) {
    throw new Error('CAMPAIGN_MANIFEST_MISMATCH');
  }
  if (c.manifest.mode === 'native' && (!c.manifest.sourceRevision.revision
    || c.lots.some(l => !l.manifest.sourceRevision.revision))) throw new Error('CAMPAIGN_SOURCE_REVISION_REQUIRED');
  if (c.manifest.mode === 'native' && c.lots.some(l => l.manifest.budgets.maxCostUsd === null)) throw new Error('CAMPAIGN_NATIVE_BUDGET_REQUIRED');
  return c;
}

export function createCampaign(campaignId: string, sourceRevision: Campaign['manifest']['sourceRevision'], manifests: LotManifest[]): Campaign {
  const lots: Lot[] = manifests.map(input => {
    const manifest = LotManifestSchema.parse(input);
    return { manifest, manifestHash: digest(manifest), version: 0, state: 'queued', verdict: 'unknown', reason: null, attempts: [], artifacts: [] };
  });
  const manifest = CampaignManifestSchema.parse({ schemaVersion: 1, campaignId, sourceRevision, lotManifestHashes: lots.map(l => l.manifestHash), mode: 'native', historicalDigest: null });
  return parseCampaign({ manifest, manifestHash: digest(manifest), lots, legacy: null });
}

const edges: Record<CampaignState, CampaignState[]> = {
  queued: ['leased', 'blocked', 'cancelled'],
  leased: ['running', 'retry_wait', 'blocked', 'failed', 'cancelled', 'interrupted'],
  running: ['awaiting_review', 'retry_wait', 'blocked', 'failed', 'cancelled', 'interrupted'],
  awaiting_review: ['accepted', 'leased', 'retry_wait', 'blocked', 'failed', 'cancelled'],
  retry_wait: ['leased', 'blocked', 'failed', 'cancelled'],
  blocked: ['queued', 'cancelled'], failed: ['retry_wait', 'cancelled'],
  interrupted: ['retry_wait', 'cancelled'], accepted: [], cancelled: [],
};
export function assertTransition(from: CampaignState, to: CampaignState): void {
  if (!edges[from].includes(to)) throw new Error('CAMPAIGN_INVALID_TRANSITION');
}

/** A receipt of execution is distinct from a quality verdict. Missing evidence stays unknown. */
export function assertAcceptable(lot: Lot): void {
  const author = [...lot.attempts].reverse().find(a => a.role === 'author');
  if (!author || author.termination !== 'completed' || author.verdict !== 'pass'
    || !author.candidateHash || author.identity.modelFamily === 'unknown'
    || digest(author.sourceRevision) !== digest(lot.manifest.sourceRevision)) throw new Error('CAMPAIGN_REVIEW_REQUIRED');
  const families = new Set([author.identity.modelFamily]);
  for (const role of new Set(lot.manifest.reviewPolicy.requiredRoles)) {
    const review = [...lot.attempts].reverse().find(a => a.role === role);
    if (!review || review.termination !== 'completed' || review.verdict !== 'pass'
      || review.candidateHash !== author.candidateHash || !review.artifacts.length
      || digest(review.sourceRevision) !== digest(author.sourceRevision)
      || review.identity.modelFamily === 'unknown' || families.has(review.identity.modelFamily)) {
      throw new Error('CAMPAIGN_REVIEW_REQUIRED');
    }
    families.add(review.identity.modelFamily);
  }
  if (!author.artifacts.some(a => a.kind === 'candidate' && a.sha256 === author.candidateHash)) throw new Error('CAMPAIGN_CANDIDATE_REQUIRED');
}
