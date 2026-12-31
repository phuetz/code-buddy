import { isTruthyEnv } from '../../providers/model-egress.js';
import { isNativeSandboxEnabled } from '../../security/native-sandbox.js';
import { queryTerms } from '../../tools/tool-terms.js';
import { getFeatureInventory } from './feature-inventory.js';

type Inventory = ReturnType<typeof getFeatureInventory>;
let inventory: Inventory | undefined;

// Only configuration is observable here. Never probe a device, start a service,
// resolve a path or include an environment value in an answer.
function configured(flag: string, env: NodeJS.ProcessEnv): boolean {
  const value = env[flag];
  switch (flag) {
    case 'CODEBUDDY_PROVIDER_FALLBACK':
      return isTruthyEnv(value) || isTruthyEnv(env.CODEBUDDY_LLM_FAILOVER);
    case 'CODEBUDDY_NATIVE_SANDBOX':
      return isNativeSandboxEnabled(env);
    case 'CODEBUDDY_DIFF_REVIEW':
      return ['static', 'full'].includes(value?.toLowerCase() ?? '');
    case 'CODEBUDDY_SELF_IMPROVE':
      return ['true', 'auto-apply'].includes(value?.trim().toLowerCase() ?? '');
    case 'CODEBUDDY_SELF_IMPROVE_STRATEGIES':
    case 'CODEBUDDY_SKILL_EXCHANGE':
      return isTruthyEnv(value);
    case 'CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT':
    case 'CODEBUDDY_SENSORY_TOKEN':
      return Boolean(value);
    default:
      return value === 'true';
  }
}

function activation(flag: string): string {
  switch (flag) {
    case 'CODEBUDDY_DIFF_REVIEW': return flag + '=static';
    case 'CODEBUDDY_NATIVE_SANDBOX': return flag + '=auto';
    case 'CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT': return flag + '=<racine autorisée>';
    case 'CODEBUDDY_SENSORY_TOKEN': return flag + ' (à configurer en privé)';
    default: return flag + '=true';
  }
}

function entryLabel(entry: string): string {
  const [kind, source = '', name] = entry.split(':');
  if (kind === 'auto') return 'auto/' + name;
  if (kind === 'slash') return '/' + source;
  if (kind === 'cli') {
    const parent = source?.endsWith('/improve-command.ts') ? 'improve '
      : source?.endsWith('/skills-cli/index.ts') ? 'skills ' : '';
    return 'buddy ' + parent + name;
  }
  return source;
}

export function describeFeatures(focus: string, env: NodeJS.ProcessEnv = process.env) {
  // Cache the installed declarations, never the state of their switches.
  inventory ??= getFeatureInventory();
  const terms = new Set(queryTerms(focus.slice(0, 1000)));
  const rows = inventory.map(({ id, name, gate, requires, when, entries, area }) => {
    const missing = (gate ? [gate, ...requires ?? []] : []).filter(flag => !configured(flag, env));
    const labels = entries.map(entryLabel);
    const keywords = new Set(queryTerms([name, id, when, gate?.slice(10)].join(' ')));
    const score = [...keywords].filter(term => term.length >= 3 && terms.has(term)).length;
    return { id, name, area, gate, when, entries: labels, enabled: !missing.length,
      activation: missing.map(activation), score };
  });
  return rows.sort((a, b) => b.score - a.score);
}

type Rows = ReturnType<typeof describeFeatures>;

export function formatFeatures(rows: Rows): string {
  const lines = rows.map(row => {
    const status = !row.gate ? 'intégrée' : row.enabled ? 'activée' : 'éteinte';
    const action = row.enabled ? '' : ' — ' + row.activation.join(' + ');
    return `${row.name} [${status}] ${row.entries.join(', ')} — ${row.when}${action}`;
  });
  return [
    'Configuration du processus, sans preuve de disponibilité ni autorisation d’exécution.',
    'Proposer les options éteintes pertinentes à la personne sans jamais les activer. Réglages à appliquer au lancement du processus concerné.',
    ...lines,
  ].join('\n');
}

/** One bounded hint on a specific match. No user text or free-form file content
 * is copied to the system prompt. Require two terms or an explicit switch. */
export function optionalFeatureHint(message: string): string | undefined {
  // Passive learning switches belong in the explicit inventory. Advertising
  // them here would change every matching prompt while the switches are off.
  const rows = describeFeatures(message).filter(row => row.gate && !row.enabled &&
    !['tool-selection-feedback', 'learning-finalize', 'lesson-error-recall', 'lesson-outcomes', 'tool-reliability-ranking', 'capability-hints', 'learning-paired-review', 'lesson-retirement-review'].includes(row.id));
  const words = new Set(queryTerms(message.slice(0, 1000)));
  const flags = new Set(message.match(/\bCODEBUDDY_[A-Z_]+\b/g));
  if (flags.has('CODEBUDDY_LLM_FAILOVER')) flags.add('CODEBUDDY_PROVIDER_FALLBACK');
  const requiredBy = new Set(inventory?.filter(feature =>
    feature.requires?.some(flag => flags.has(flag) && !configured(flag, process.env))
  ).map(feature => feature.id));
  const explicit = rows.find(row => row.gate && flags.has(row.gate))
    ?? rows.find(row => requiredBy.has(row.id));
  const best = explicit ?? rows.find(candidate => {
    if (!candidate.gate || candidate.score < 2) return false;
    // A generic activity (e.g. reading text aloud) does not imply a request
    // for a background service (e.g. a permanent microphone loop).
    const terms = new Set(queryTerms([candidate.name, candidate.id, candidate.gate.slice(10)].join(' ')));
    const hits = [...terms].filter(t => t.length >= 3 && t !== 'faire' && words.has(t));
    return hits.length >= 2 || (hits.length === 1 && candidate.score >= 3);
  });
  if (!best) return;
  return `Optional feature ${best.id} is off. If relevant, offer ${best.activation.join(' + ')} to the user, never enable it yourself.`;
}
