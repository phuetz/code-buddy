import { describeFeatures } from '../self-improvement/feature-status.js';
import { filterToolsForModel, getModelToolConfig } from '../../config/model-tools.js';
import { isToolVisibleForSurface } from '../../config/feature-surface.js';
import { catalogMetadataFor } from '../../tools/metadata.js';
import { getToolSearchIndex } from '../../tools/tool-search.js';
import { userDataToolRefusal } from '../../security/user-data-scope.js';
import { isToolOfferedInCurrentMode } from './mode-tool-filter.js';

/** Consult the already assembled catalog. Do not initialize a service or expand the cache. */
export class CapabilityHints {
  private failures = new Map<string, { first: number; repeated: boolean }>();
  private suggested = false;
  private seen = new Set<string>();

  observe(name: string, success: boolean, round: number): void {
    if (success) this.failures.delete(name);
    else {
      const first = this.failures.get(name)?.first ?? round;
      this.failures.set(name, { first, repeated: first !== round });
    }
  }

  suggest(query: string, offered: string[], scores: ReadonlyMap<string, number> | undefined,
    model: string, allowed: readonly string[] | undefined): string | undefined {
    if (this.suggested || !scores) return;
    for (const name of offered) this.seen.add(name);
    if (!offered.includes('tool_search')) return;
    const failed = [...this.failures].filter(([, state]) => state.repeated);
    if (!failed.length) return;
    const index = getToolSearchIndex();
    for (const row of describeFeatures(query)) {
      if (!row.enabled || row.score < 2) continue;
      for (const name of row.entries) {
        const meta = catalogMetadataFor(name);
        if (meta?.effect !== 'read' || this.seen.has(name) || !scores.has(name) ||
            !index.getTool(name) || (allowed && !allowed.includes(name)) ||
            !isToolVisibleForSurface(name) || !isToolOfferedInCurrentMode(name) ||
            userDataToolRefusal(name, true) || !filterToolsForModel([name], getModelToolConfig(model)).length) continue;
        if (!failed.some(([tool]) => catalogMetadataFor(tool)?.category === meta.category)) continue;
        this.suggested = true;
        return `Après plusieurs échecs, tool_search peut retrouver ${name} — ${row.when} Les autorisations habituelles restent nécessaires.`;
      }
    }
    return undefined;
  }
}
