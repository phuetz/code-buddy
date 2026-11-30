import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireHarness, requireIndependent, modelFamily, type ModelIdentity } from './family.js';
import { HarnessRegistry, contained, object, optionalJSON, parseStages, type HarnessStage } from './registry.js';
import { NEGATIVE_REVIEWS, POSITIVE_REVIEWS, readVerdict } from './verdict.js';
export interface LaunchRequest { stage: HarnessStage; role: 'author' | 'reviewer'; round: number; previousReview?: string; authorReport?: string }
/** The adapter must report the effective identity (including any provider fallback). */
export interface LaunchResult { report: string; identity: ModelIdentity }
export type HarnessLauncher = (request: LaunchRequest) => Promise<LaunchResult>;
async function atomic(directory: string, relative: string, value: unknown): Promise<void> {
  const target = await contained(directory, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, target);
  } finally { await fs.rm(temp, { force: true }); }
}
/** New lots only. Historical lots remain read-only; no implicit migration or relaunch. */
export async function createHarnessLot(registry: HarnessRegistry, lot: string,
  author: HarnessStage, reviewer: HarnessStage): Promise<void> {
  requireHarness();
  parseStages([[author, reviewer]]);
  requireIndependent(author, reviewer);
  if (author.report || reviewer.report) throw new Error('Nouveaux lots : rapports standards requis');
  const directory = await registry.directory(lot);
  await fs.mkdir(directory); // exclusive ownership; never overwrite an existing lot
  await atomic(directory, 'FILE.json', [[author, reviewer]]);
  await atomic(directory, 'HARNESS.json', { version: 1, negativeReviews: 0, phase: 'ready' });
}
export async function runHarnessLot(registry: HarnessRegistry, lot: string,
  launch: HarnessLauncher): Promise<string> {
  requireHarness();
  const directory = await registry.directory(lot);
  const lockPath = await contained(directory, '.harness.lock');
  const lock = await fs.open(lockPath, 'wx', 0o600);
  try {
    const control = object(await optionalJSON(await contained(directory, 'HARNESS.json')));
    if (control.version !== 1 || control.phase !== 'ready' || control.negativeReviews !== 0
      || await optionalJSON(await contained(directory, 'TERMINE.json')) !== undefined) {
      throw new Error('Lot historique, terminé ou interrompu : arbitrage requis');
    }
    const stages = await registry.stages(lot);
    const [author, reviewer] = stages;
    if (stages.length !== 2 || !author || !reviewer || author.report || reviewer.report) throw new Error('Deux étapes standards requises');
    requireIndependent(author, reviewer);
    let negatives = 0;
    let previousReview: string | undefined;
    const end = async (status: string, reason: string): Promise<string> => {
      await atomic(directory, 'HARNESS.json', { version: 1, negativeReviews: negatives, phase: 'ended', reason });
      await atomic(directory, 'TERMINE.json', { status, reason, ended: Date.now() / 1000, automatic_merge: false });
      return status;
    };
    for (let round = 1; round <= 2; round++) {
      let actualAuthor: ModelIdentity = author;
      let authorReport: string | undefined;
      for (const [role, stage] of [['author', author], ['reviewer', reviewer]] as const) {
        requireHarness();
        if (role === 'reviewer') requireIndependent(actualAuthor, reviewer);
        await atomic(directory, 'HARNESS.json', { version: 1, negativeReviews: negatives, phase: 'running', round, role });
        await atomic(directory, `${stage.name}/etat.json`, { status: 'running', agent: stage.agent, round });
        try {
          const result = await launch({ stage: { ...stage }, role, round, previousReview, authorReport });
          if (!modelFamily(result.identity) || modelFamily(result.identity) !== modelFamily(stage)) {
            throw new Error('Famille effective différente de la famille autorisée');
          }
          if (role === 'author') { actualAuthor = result.identity; authorReport = result.report; }
          else requireIndependent(actualAuthor, result.identity);
          const verdict = readVerdict(result.report);
          // Retain every review even when the next round replaces RAPPORT.md.
          const report = await contained(directory, `${stage.name}/RAPPORT-${round}.md`);
          await fs.writeFile(report, result.report, { flag: 'wx', mode: 0o600 });
          await fs.writeFile(await contained(directory, `${stage.name}/RAPPORT.md`), result.report, { mode: 0o600 });
          await atomic(directory, `${stage.name}/etat.json`, {
            status: 'reported-awaiting-pilot-review', ...result.identity, round, verdict,
          });
          if (role === 'author' && !['LIVRÉ', 'PARTIEL'].includes(verdict)) {
            return end('queue-ended-needs-attention', 'Verdict auteur absent ou non livré');
          }
          if (role === 'reviewer') {
            if (POSITIVE_REVIEWS.has(verdict)) return end('queue-ended-awaiting-pilot-review', 'Revue positive, décision du pilote requise');
            if (!NEGATIVE_REVIEWS.has(verdict)) return end('queue-ended-needs-attention', 'Verdict de revue inconnu');
            negatives++;
            previousReview = result.report;
            await atomic(directory, 'HARNESS.json', { version: 1, negativeReviews: negatives, phase: 'running', round });
          }
        } catch (error) {
          await atomic(directory, `${stage.name}/etat.json`, { status: 'needs-attention', launcher_error: (error as Error).message, round });
          return end('queue-ended-needs-attention', (error as Error).message);
        }
      }
    }
    await atomic(directory, 'ESCALADE.json', { negativeReviews: negatives, reason: 'Deux revues négatives', automatic_merge: false });
    return end('queue-ended-needs-attention', 'Escalade après deux revues négatives');
  } finally { await lock.close(); await fs.unlink(lockPath); }
}
