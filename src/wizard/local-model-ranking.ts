import { loadLocalModelPolicy } from '../config/local-model-policy.js';
/**
 * Rank installed local models for the first-run wizard.
 *
 * Ollama's `/api/tags` lists models most recently modified first, so the
 * wizard's "choice 1" used to be whatever the user pulled last. Choice 1 must
 * instead be the model most likely to finish a coding task on this machine:
 *
 *   1. structured tool calls declared in `model-tools.ts` (otherwise the agent
 *      cannot edit a file or run a command at all);
 *   2. weights that fit in the memory available now;
 *   3. prefer the configured medium-size range, then the largest in that range;
 *   4. Ollama's own order as the stable tie-break.
 *
 * Very large models stay available for an explicit choice. The first choice
 * balances agent capability and startup cost; small models retain their warning.
 */
import { readFileSync } from 'fs';
import { freemem } from 'os';
import { findModelToolConfig } from '../config/model-tools.js';
import type { OllamaModelCandidate } from './environment-detection.js';

/** Below this many billion parameters a model is labelled "small" for agentic coding. */
export const SMALL_AGENT_MODEL_PARAMS_B = 8;
/** From this many billion parameters the wizard warns that local steps can take minutes. */
export const LARGE_LOCAL_MODEL_PARAMS_B = 20;

export interface RankedLocalModel {
  name: string;
  /** Billions of parameters as reported by Ollama, or null. */
  paramsB: number | null;
  /** Structured tool calls declared in model-tools.ts. */
  agentCapable: boolean;
  /** Weights smaller than the available memory (true when unknown). */
  fitsMemory: boolean;
  /** Tool-calling model below SMALL_AGENT_MODEL_PARAMS_B. */
  small: boolean;
  /** Short note shown next to the choice. */
  hint: string;
}

export function parseParameterSizeB(raw: string | undefined): number | null {
  const match = raw?.trim().match(/^(\d+(?:\.\d+)?)\s*([BMK])$/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2]!.toUpperCase();
  return unit === 'B' ? value : unit === 'M' ? value / 1000 : value / 1_000_000;
}

/** MemAvailable on Linux (free + reclaimable cache); os.freemem() elsewhere. */
export function availableMemoryBytes(): number {
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const kb = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1];
    if (kb) return Number(kb) * 1024;
  } catch {
    // Not Linux, or /proc unreadable.
  }
  return freemem();
}

function weightOf(model: OllamaModelCandidate, paramsB: number | null): number {
  if (paramsB !== null) return paramsB;
  // ~0.6 GB per billion parameters at the usual Q4 quantization.
  return typeof model.sizeBytes === 'number' && model.sizeBytes > 0 ? model.sizeBytes / 0.6e9 : 0;
}

function formatParams(paramsB: number | null): string {
  return paramsB === null ? '' : `${paramsB >= 10 ? paramsB.toFixed(1).replace(/\.0$/, '') : String(paramsB)}B`;
}

export function rankLocalModelsForCoding(
  models: readonly OllamaModelCandidate[],
  availableMemory: number,
  options: { preferMedium?: boolean } = {},
): RankedLocalModel[] {
  const memory = Number.isFinite(availableMemory) && availableMemory > 0 ? availableMemory : 0;
  const policy = loadLocalModelPolicy();
  const entries = models.map((model, index) => {
    const paramsB = parseParameterSizeB(model.parameterSize);
    const agentCapable = findModelToolConfig(model.name)?.supportsToolCalls === true;
    const fitsMemory = !memory || typeof model.sizeBytes !== 'number' || model.sizeBytes < memory;
    const weight = weightOf(model, paramsB);
    const small = agentCapable && weight > 0 && weight < SMALL_AGENT_MODEL_PARAMS_B;
    const tier = agentCapable ? (fitsMemory ? 0 : 1) : 2;
    const sizeBand = options.preferMedium === false ? 0
      : weight >= policy.recommendedMinParamsB && weight <= policy.recommendedMaxParamsB ? 0
        : weight < policy.recommendedMinParamsB ? 1 : 2;
    return { model, index, paramsB, agentCapable, fitsMemory, small, weight, tier, sizeBand };
  });
  entries.sort((a, b) => a.tier - b.tier || a.sizeBand - b.sizeBand || b.weight - a.weight || a.index - b.index);
  return entries.map((entry, position) => {
    const size = formatParams(entry.paramsB);
    const notes: string[] = [];
    if (size) notes.push(size);
    if (!entry.agentCapable) {
      notes.push('chat only, cannot edit files or run commands');
    } else if (!entry.fitsMemory) {
      notes.push('larger than the memory free right now');
    } else if (entry.small) {
      notes.push('fast, but often fails multi-step code tasks');
    } else if (position === 0) {
      notes.push('recommended for code tasks');
    }
    return {
      name: entry.model.name,
      paramsB: entry.paramsB,
      agentCapable: entry.agentCapable,
      fitsMemory: entry.fitsMemory,
      small: entry.small,
      hint: notes.join(' · '),
    };
  });
}

/** Wizard labels, in recommended order, plus the reverse mapping to model ids. */
export function buildLocalModelChoices(
  models: readonly OllamaModelCandidate[],
  availableMemory: number,
): { ranked: RankedLocalModel[]; choices: string[]; modelForChoice: (label: string) => string | null } {
  const ranked = rankLocalModelsForCoding(models, availableMemory);
  const byLabel = new Map<string, string>();
  const choices = ranked.map((model) => {
    const label = model.hint ? `${model.name} — ${model.hint}` : model.name;
    byLabel.set(label, model.name);
    return label;
  });
  return { ranked, choices, modelForChoice: (label) => byLabel.get(label) ?? null };
}

/**
 * Honest note printed after the user picked a local model, or '' when the pick
 * is the strongest capable model. Never blocks the choice.
 */
export function localModelChoiceNote(picked: string, ranked: readonly RankedLocalModel[]): string {
  const entry = ranked.find((model) => model.name === picked);
  if (!entry) return '';
  const stronger = ranked.find((model) => model.agentCapable && model.fitsMemory && !model.small && model.name !== picked);
  const alternative = stronger
    ? `use ${stronger.name} (\`buddy --model ${stronger.name}\`, or \`buddy onboard\` to change the default) or sign in to a cloud provider with \`buddy login\``
    : 'install a larger tool-calling model with `ollama pull`, or sign in to a cloud provider with `buddy login`';
  if (!entry.agentCapable) {
    return `  ⚠️ ${picked} has no declared tool calls: Code Buddy can chat with it but cannot edit files or run commands. For code tasks, ${alternative}.`;
  }
  if (entry.small) {
    return `  ⚠️ ${picked} is a small model (${formatParams(entry.paramsB) || 'size unknown'}). It answers quickly but often fails multi-step code tasks on its own. For reliable code changes, ${alternative}.`;
  }
  if (entry.agentCapable && entry.paramsB !== null && entry.paramsB >= LARGE_LOCAL_MODEL_PARAMS_B) {
    return `  ℹ️ ${picked} is a large local model (${formatParams(entry.paramsB)}). On an integrated GPU it can generate only a few tokens per second, so each step can take minutes and a small code task 15 minutes or more. Code Buddy keeps working while the counter runs. For faster answers, sign in to a cloud provider with \`buddy login\`.`;
  }
  return '';
}
