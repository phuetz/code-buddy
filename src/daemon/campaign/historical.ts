import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { writeFileAtomicSync } from '../../utils/atomic-write.js';
import { assertOutsideHistoricalTrees } from './historical-paths.js';
import {
  assertCampaignEnabled, bytesDigest, digest, parseCampaign, LotManifestSchema,
  type Campaign, type Lot, type Attempt, type CampaignState, type Artifact,
} from './schema.js';

// Unknown fields survive in the byte-for-byte legacy bundle. They never become
// commands, inferred permissions, model identities or a quality acceptance.
const stageSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/), agent: z.string().min(1),
  cwd: z.string().min(1), seconds: z.number().positive().optional(), retries: z.number().int().nonnegative().optional(),
  add_dirs: z.array(z.string()).optional(), model: z.string().optional(),
}).passthrough();
const queueSchema = z.array(z.array(stageSchema));
const stateSchema = z.object({ status: z.string().optional(), attempts: z.array(z.record(z.unknown())).optional(), point_sur: z.string().optional() }).passthrough();
type LegacyFile = NonNullable<Campaign['legacy']>['files'][number];

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}
function readSource(root: string, relative: string, files: LegacyFile[]): unknown | undefined {
  const file = path.resolve(root, relative);
  if (!inside(root, file)) throw new Error('CAMPAIGN_HISTORICAL_PATH_ESCAPE');
  if (!fs.existsSync(file)) return undefined;
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()
    || !inside(root, fs.realpathSync(file))) throw new Error('CAMPAIGN_HISTORICAL_UNSAFE_PATH');
  if (fs.statSync(file).size > 16 * 1024 * 1024) throw new Error('CAMPAIGN_HISTORICAL_FILE_TOO_LARGE');
  const content = fs.readFileSync(file, 'utf8');
  const value: unknown = JSON.parse(content);
  files.push({ path: relative, content, sha256: bytesDigest(content) });
  return value;
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function seconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value * 1000) : null;
}
function state(value: unknown, ended: boolean): { state: CampaignState; reason: string | null } {
  switch (value) {
    case undefined: return { state: ended ? 'awaiting_review' : 'queued', reason: ended ? 'legacy_queue_ended_without_verdict' : null };
    case 'pending': case 'queued': return { state: 'queued', reason: null };
    case 'reported-awaiting-pilot-review': case 'completed': case 'done':
      return { state: 'awaiting_review', reason: 'legacy_quality_unverified' };
    case 'running': return { state: 'interrupted', reason: 'historical_running_not_reconciled' };
    case 'needs-attention': case 'failed': case 'launch-failed': return { state: 'failed', reason: 'legacy_execution_failure' };
    case 'retry_wait': return { state: 'retry_wait', reason: 'legacy_retry' };
    case 'cancelled': return { state: 'cancelled', reason: 'legacy_cancelled' };
    case 'interrupted': return { state: 'interrupted', reason: 'legacy_interrupted' };
    default: return { state: 'blocked', reason: `legacy_status:${String(value)}` };
  }
}

/** Observation only: no subprocess, no Git query, no writes/recovery at source. */
export function importHistorical(source: string, sourceRevision: Campaign['manifest']['sourceRevision']): Campaign {
  assertCampaignEnabled();
  const root = fs.realpathSync(source);
  const files: LegacyFile[] = [];
  const queue = queueSchema.parse(readSource(root, 'FILE.json', files));
  const ended = readSource(root, 'TERMINE.json', files) !== undefined;
  readSource(root, 'REPRISES.json', files);
  const rootValue = readSource(root, 'etat.json', files);
  const rootState = rootValue === undefined ? {} : stateSchema.parse(rootValue);
  const warnings: string[] = [];
  const lots: Lot[] = [];
  for (const [groupIndex, group] of queue.entries()) {
    for (const stage of group) {
      const raw = stateSchema.parse(readSource(root, path.join(stage.name, 'etat.json'), files) ?? rootState);
      const sourcePoint = typeof raw.point_sur === 'string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(raw.point_sur) ? raw.point_sur : null;
      const revision = { repository: stage.cwd, revision: sourcePoint, origin: sourcePoint ? 'historical-state' as const : 'unknown' as const };
      if (!sourcePoint) warnings.push(`${stage.name}:sourceRevision_unknown`);
      const role = /revue|review/.test(stage.name) ? 'reviewer' as const : 'author' as const;
      const identity = { agent: stage.agent, provider: 'unknown', model: stage.model ?? 'unknown', modelFamily: 'unknown' };
      warnings.push(`${stage.name}:modelFamily_unknown`);
      const manifest = LotManifestSchema.parse({
        schemaVersion: 1, lotId: stage.name, mission: `Historical ${path.basename(root)}/${stage.name} (group ${groupIndex})`,
        sourceRevision: revision, allowedRoots: stage.add_dirs ?? [stage.cwd],
        prohibitions: ['observation only; never dispatch historical work'], criteria: [], roles: [{ role, identity }],
        reviewPolicy: { requiredRoles: ['reviewer'] },
        budgets: { maxAttempts: (stage.retries ?? 0) + 1, maxCostUsd: null, deadlineAt: null },
      });
      const artifacts: Artifact[] = files.filter(f => f.path === path.join(stage.name, 'etat.json')).map(f => ({
        id: `legacy-state-${stage.name}`, path: path.join(root, f.path), sha256: f.sha256, bytes: Buffer.byteLength(f.content), kind: 'state',
      }));
      const attempts: Attempt[] = Array.isArray(raw.attempts) ? raw.attempts.map((a: unknown, index: number) => {
        const item = record(a);
        const startedAt = seconds(item.started);
        const endedAt = seconds(item.ended);
        return {
          attemptId: `${stage.name}-${index + 1}`, parentAttemptId: index ? `${stage.name}-${index}` : null,
          role, identity, sourceRevision: revision, lease: null,
          sessionId: typeof item.resume === 'string' ? item.resume : null, startedAt, endedAt, heartbeatAt: null,
          deadlineAt: startedAt !== null && stage.seconds ? startedAt + Math.floor(stage.seconds * 1000) : null,
          costUsd: null, termination: endedAt === null ? 'interrupted' : item.quota_429 === true ? 'quota' : item.exit_code === 0 ? 'completed' : 'infra_failure',
          verdict: 'unknown', candidateHash: null, artifacts: [],
        };
      }) : [];
      lots.push({ manifest, manifestHash: digest(manifest), version: 0, ...state(raw.status, ended), verdict: 'unknown', attempts, artifacts });
    }
  }
  const legacy = { sourceRoot: root, files, warnings };
  const manifest: Campaign['manifest'] = {
    schemaVersion: 1, campaignId: path.basename(root), sourceRevision, lotManifestHashes: lots.map(l => l.manifestHash),
    mode: 'historical-observation', historicalDigest: digest(legacy),
  };
  return parseCampaign({ manifest, manifestHash: digest(manifest), lots, legacy });
}

/** Export the original bytes, including unknown fields, only into a new directory.
 * The caller cannot overwrite a source tree, an existing export or a symlink.
 */
export function exportHistorical(value: unknown, destination: string, knownCampaigns: readonly Campaign[] = []): void {
  assertCampaignEnabled();
  const campaign = parseCampaign(value);
  const files = campaign.legacy?.files ?? nativeLegacyFiles(campaign);
  const sources = [campaign, ...knownCampaigns.map(parseCampaign)].flatMap(c => c.legacy ? [c.legacy.sourceRoot] : []);
  const target = assertOutsideHistoricalTrees(destination, 'CAMPAIGN_EXPORT_OVER_SOURCE', sources);
  if (fs.lstatSync(path.resolve(destination), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('CAMPAIGN_EXPORT_UNSAFE_PATH');
  // Validate the whole bundle before creating anything.
  for (const file of files) {
    if (path.isAbsolute(file.path) || !inside(target, path.resolve(target, file.path))) throw new Error('CAMPAIGN_EXPORT_UNSAFE_PATH');
  }
  fs.mkdirSync(target, { mode: 0o700 });
  for (const file of files) writeFileAtomicSync(path.join(target, file.path), file.content);
}

/** Native state -> old JSON envelopes. Extra Code Buddy metadata preserves the
 * typed state/manifest; old consumers see an observation awaiting pilot review.
 * An export never means permission to dispatch or an automatic quality verdict.
 */
function nativeLegacyFiles(campaign: Campaign): LegacyFile[] {
  const files: LegacyFile[] = [];
  const add = (name: string, value: unknown): void => {
    const content = `${JSON.stringify(value, null, 2)}\n`;
    files.push({ path: name, content, sha256: bytesDigest(content) });
  };
  add('FILE.json', [campaign.lots.map(l => ({
    name: l.manifest.lotId, agent: l.manifest.roles[0]!.identity.agent,
    cwd: l.manifest.sourceRevision.repository, add_dirs: l.manifest.allowedRoots,
    retries: l.manifest.budgets.maxAttempts - 1, network: false,
    report: `${l.manifest.lotId}/RAPPORT.md`,
    codebuddy_manifest: l.manifest, codebuddy_manifest_hash: l.manifestHash,
  }))]);
  const statuses: Record<CampaignState, string> = {
    queued: 'queued', leased: 'running', running: 'running', awaiting_review: 'reported-awaiting-pilot-review',
    accepted: 'reported-awaiting-pilot-review', retry_wait: 'retry_wait', blocked: 'blocked-by-upstream',
    failed: 'needs-attention', cancelled: 'cancelled', interrupted: 'interrupted',
  };
  for (const l of campaign.lots) add(path.join(l.manifest.lotId, 'etat.json'), {
    status: statuses[l.state], agent: l.manifest.roles[0]!.identity.agent,
    cwd: l.manifest.sourceRevision.repository, point_sur: l.manifest.sourceRevision.revision,
    codebuddy_state: l.state, codebuddy_verdict: l.verdict,
    codebuddy_attempts: l.attempts, codebuddy_artifacts: l.artifacts,
    // Importers must not mistake absent legacy execution data for a success.
    attempts: [],
  });
  if (campaign.lots.every(l => ['accepted', 'failed', 'cancelled'].includes(l.state))) {
    add('TERMINE.json', { status: 'queue-ended-awaiting-pilot-review', automatic_merge: false });
  }
  add('REPRISES.json', {});
  return files;
}
