import { withFileLockSync } from '../utils/file-lock.js';
import { join } from 'node:path';
import { LessonCandidateQueue } from './lesson-candidate-queue.js';
import { canUseProjectLearning } from '../utils/headless-project-state.js';
import { catalogMetadataFor } from '../tools/metadata.js';
import type { RunEvent } from '../observability/run-store.js';
import { getLessonsTracker, LessonsTracker, type LessonItem } from './lessons-tracker.js';
import { repositoryStateDirectory } from './economizer/store.js';
import {
  digest, eligible, MIN_SESSIONS, readRetirements, retirementFile, retirementMask, writeRetirements, version, type Row,
} from './lesson-retirement-state.js';

export async function openLessonRetirement(cwd: string) {
  if (process.env.CODEBUDDY_LESSON_RETIREMENT_REVIEW !== 'true' || !await canUseProjectLearning(cwd)) return;
  return new LessonRetirementReview(cwd);
}

/** A decision masks one version for future injections. Never rewrite lessons or provenance. */
class LessonRetirementReview {
  readonly include: (item: LessonItem) => boolean;

  constructor(private readonly cwd: string) {
    this.include = retirementMask(cwd);
  }

  /** A failed recommendation followed by a successful alternative of the same
   * kind is a signal only. Never count unrelated task failures or retries. */
  observe(item: LessonItem, tool: string, events: RunEvent[], session: string, run: string): void {
    const meta = catalogMetadataFor(tool);
    if (!eligible(item) || meta?.effect !== 'read' || !['file_read', 'file_search'].includes(meta.category)) return;
    const current = getLessonsTracker(this.cwd).get(item.id);
    if (!current || current.locations.length !== 1 || current.locations[0]?.scope !== 'project' ||
        version(current) !== version(item)) return;
    let failed = false;
    let recovered = false;
    for (const { type, data } of events) {
      if (type !== 'tool_result' || typeof data.toolName !== 'string' || data.blockedBy) continue;
      if (data.toolName === tool) {
        if (data.success === true) return;
        if (data.success === false && !/abort|cancel|timeout|timed out|denied|refus|not executed|unknown tool|unavailable/i.test(String(data.error ?? ''))) failed = true;
      } else if (failed && data.success === true && catalogMetadataFor(data.toolName)?.category === meta.category) {
        recovered = true;
      }
    }
    if (recovered) this.contradiction(item, 'project', session, run);
  }

  contradiction(item: LessonItem, source: Row['source'], session: string, run?: string): void {
    if (!session || !eligible(item)) return;
    const file = retirementFile(this.cwd, source);
    return withFileLockSync(file, () => {
      const rows = readRetirements(file);
      if (!rows || (source === 'project' && LessonCandidateQueue.approvedIds(this.cwd).has(item.id))) return;
      const key = version(item);
      const row: Row = rows.find(r => r.source === source && r.version === key) ?? { version: key, source, status: 'pending', evidence: [] };
      const token = digest(session);
      if (row.status !== 'pending' || row.evidence.length >= MIN_SESSIONS ||
          row.evidence.some(e => e.session === token || (run && e.run === run))) return;
      row.evidence.push({ session: token, run });
      // Never evict a human decision to make space for a new observation.
      const rest = rows.filter(r => r.source !== source || r.version !== key);
      if (rest.length >= 200) {
        const index = rest.findIndex(r => r.status === 'pending' && r.evidence.length < MIN_SESSIONS);
        if (index < 0) return;
        rest.splice(index, 1);
      }
      writeRetirements(file, [...rest, row]);
    });
  }

  list() {
    const file = retirementFile(this.cwd);
    const factsFile = retirementFile(this.cwd, 'economizer');
    const rows = readRetirements(file);
    const facts = factsFile === file ? rows : readRetirements(factsFile);
    if (!rows || !facts) throw new Error('Historique des retraits illisible. Restaurer une copie valide.');
    const approved = LessonCandidateQueue.approvedIds(this.cwd);
    const items: Array<Row & { id: string }> = [];
    const collect = (tracker: LessonsTracker, source: Row['source']) => {
      for (const item of tracker.list()) {
        if (!eligible(item) || (source === 'project' && approved.has(item.id))) continue;
        const row = (source === 'project' ? rows : facts).find(r => r.source === source && r.version === version(item));
        if (!row || new Set(row.evidence.map(e => e.session)).size < MIN_SESSIONS) continue;
        const locations = tracker.get(item.id)?.locations;
        if (locations?.length === 1 && locations[0]?.scope === 'project') items.push({ ...row, id: item.id });
      }
    };
    collect(getLessonsTracker(this.cwd), 'project');
    if (facts.some(r => r.source === 'economizer')) {
      const dir = repositoryStateDirectory(this.cwd);
      collect(new LessonsTracker(dir, { projectPath: join(dir, 'lessons.md'), globalPath: join(dir, 'global-unused.md') }), 'economizer');
    }
    return items;
  }

  decide(id: string, action: string, reviewer?: string) {
    const item = this.list().find(r => r.id === id);
    if (!reviewer?.trim() || !item) throw new Error('Relecture humaine et proposition valide requises.');
    const file = retirementFile(this.cwd, item.source);
    return withFileLockSync(file, () => {
      const rows = readRetirements(file);
      if (!rows) throw new Error('Historique des retraits illisible.');
      const row = rows.find(r => r.source === item.source && r.version === item.version);
      if (!row || row.status !== item.status) throw new Error('Proposition modifiée.');
      if (action === 'restore' && row.status === 'retired') row.status = 'restored';
      else if (action === 'accept' && row.status === 'pending') row.status = 'retired';
      else if (action === 'decline' && row.status === 'pending') row.status = 'kept';
      else throw new Error('Décision incompatible avec le statut.');
      row.reviewedAt = Date.now();
      writeRetirements(file, rows);
      return { id, status: row.status };
    });
  }
}
