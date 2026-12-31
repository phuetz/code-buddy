import { withFileLockSync } from '../../utils/file-lock.js';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { ToolAnalytics } from '../../analytics/tool-analytics.js';
import { ToolMetricsTracker } from '../../observability/tool-metrics.js';
import { catalogMetadataFor } from '../../tools/metadata.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../../utils/atomic-write.js';
import { getCodeBuddyProfilePath } from '../../utils/codebuddy-home.js';
import { canUseProjectLearning } from '../../utils/headless-project-state.js';
import { logger } from '../../utils/logger.js';

const MIN_CALLS = 5;
const WINDOW = 256;
type Sample = { name: string; success: boolean; ms: number };

function valid(value: unknown): value is Sample[] {
  return Array.isArray(value) && value.length <= WINDOW && value.every(item =>
    item && typeof item.name === 'string' && catalogMetadataFor(item.name)?.name === item.name &&
    typeof item.success === 'boolean' && Number.isFinite(item.ms) && item.ms >= 0);
}

/** Snapshot at the start of a turn. Never use process-wide, multi-user metrics. */
export async function openToolReliability(cwd: string) {
  if (!await canUseProjectLearning(cwd)) return;
  const project = createHash('sha256').update(resolve(cwd)).digest('hex');
  const file = getCodeBuddyProfilePath('tool-reliability', project + '.json');
  const read = () => readJsonAtomicSync<Sample[]>(file, [], { isValid: valid });
  const samples = read();
  const metrics = new ToolMetricsTracker();
  const analytics = new ToolAnalytics();
  for (const { name, success, ms } of samples) {
    metrics.record(name, success, ms);
    analytics.recordExecution({ toolName: name, success, duration: ms, timestamp: new Date() });
  }
  const last = samples.at(-1)?.name;
  const frequent = new Set(analytics.getCommonChains(WINDOW, MIN_CALLS)
    .filter(c => c.tools.length === 2 && c.tools[0] === last).map(c => c.tools[1]));
  const next = new Set(analytics.suggestTools(undefined, last)
    .filter(s => s.basedOn === 'pattern' && frequent.has(s.toolName)).map(s => s.toolName));
  const scores = new Map<string, number>();
  for (const { name, totalCalls } of metrics.getAllMetrics()) {
    if (totalCalls >= MIN_CALLS) scores.set(name, metrics.getReliabilityScore(name) + (next.has(name) ? 0.01 : 0));
  }
  if (scores.size < 2) logger.debug('Fiabilité des outils — pas assez de données');
  return {
    scores,
    record(name: string, success: boolean, ms: number) {
      if (catalogMetadataFor(name)?.name !== name) return;
      try {
        withFileLockSync(file, () => {
          const rows = read().map(({ name, success, ms }) => ({ name, success, ms }));
          rows.push({ name, success, ms: Math.max(0, ms) });
          writeJsonAtomicSync(file, rows.slice(-WINDOW));
        });
      } catch {
        logger.debug('Tool reliability unavailable');
      }
    },
  };
}
