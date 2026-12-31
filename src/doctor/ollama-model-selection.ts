import { findModelToolConfig } from '../config/model-tools.js';
import type { OllamaModelCandidate } from '../wizard/environment-detection.js';
import { rankLocalModelsForCoding } from '../wizard/local-model-ranking.js';

const NON_AGENT_MODEL_NAME = /(?:^|[-_.:/])(?:embed(?:ding)?|rag|vision(?:[-_]?only)?)(?:$|[-_.:/])/i;
const CODING_MODEL_NAME = /(?:code|coder|coding|instruct|instruction)/i;

export interface OllamaModelSelection {
  model: string | null;
  /** A one-line explanation suitable for `buddy doctor --fix` output. */
  reason: string;
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function hasKnownSize(candidate: OllamaModelCandidate): candidate is OllamaModelCandidate & { sizeBytes: number } {
  return typeof candidate.sizeBytes === 'number' && Number.isFinite(candidate.sizeBytes) && candidate.sizeBytes > 0;
}

function isCodingModel(candidate: OllamaModelCandidate): boolean {
  return CODING_MODEL_NAME.test(
    [candidate.name, candidate.family, candidate.parameterSize].filter(Boolean).join(' '),
  );
}

/**
 * Select an installed Ollama model for the agent loop.
 *
 * The order is deliberate and fail-closed: structured tool calls must be
 * declared by `model-tools.ts`; the model size must be known and fit below
 * the memory available now; then a medium-size model is preferred, as in the
 * first-run wizard (`rankLocalModelsForCoding`). Embedding, RAG, and
 * vision-only names never enter the candidate pool.
 */
export function selectOllamaModel(
  candidates: readonly OllamaModelCandidate[],
  availableMemoryBytes: number,
  options: { remote?: boolean; preferred?: readonly (string | undefined)[] } = {},
): OllamaModelSelection {
  // The ranking is only for automatic choices. Keep an installed explicit choice.
  for (const preferred of options.preferred ?? []) {
    const id = preferred?.trim().toLowerCase();
    const saved = id && candidates.find(candidate => candidate.name.trim().toLowerCase() === id);
    if (saved) return { model: saved.name, reason: 'preserving the model already selected in settings' };
  }
  // A server on another machine loads models in ITS memory: this machine's
  // free RAM says nothing about what fits there.
  if (options.remote) {
    const remote = candidates
      .map((candidate) => ({ ...candidate, name: candidate.name.trim() }))
      .filter((candidate) => candidate.name.length > 0)
      .filter((candidate) => !NON_AGENT_MODEL_NAME.test(candidate.name))
      .filter((candidate) => findModelToolConfig(candidate.name)?.supportsToolCalls === true);
    if (remote.length === 0) {
      return { model: null, reason: 'no installed model on the remote Ollama server meets tool-calling, non-embed/rag/vision-only' };
    }
    const ranked = rankLocalModelsForCoding(remote, 0, { preferMedium: false });
    const selected = remote.find((candidate) => candidate.name === ranked[0]!.name)!;
    const params = ranked[0]!.paramsB !== null ? `, ${ranked[0]!.paramsB}B parameters` : '';
    const size = hasKnownSize(selected) ? `${formatGiB(selected.sizeBytes)}, ` : '';
    return {
      model: selected.name,
      reason: `tool-calling, ${size}largest on the remote Ollama server${params}${isCodingModel(selected) ? ', instruct/coder family' : ''}`,
    };
  }
  const availableMemory = Number.isFinite(availableMemoryBytes) && availableMemoryBytes > 0
    ? availableMemoryBytes
    : 0;
  const normalized = candidates
    .map((candidate) => ({ ...candidate, name: candidate.name.trim() }))
    .filter((candidate) => candidate.name.length > 0)
    .filter((candidate) => !NON_AGENT_MODEL_NAME.test(candidate.name))
    .filter((candidate) => findModelToolConfig(candidate.name)?.supportsToolCalls === true)
    .filter(hasKnownSize)
    .filter((candidate) => candidate.sizeBytes < availableMemory);

  if (normalized.length === 0) {
    return {
      model: null,
      reason: `no installed model meets tool-calling, non-embed/rag/vision-only, known-size < ${formatGiB(availableMemory)} free RAM`,
    };
  }

  // Share the first-run recommendation while keeping larger models selectable.
  const ranked = rankLocalModelsForCoding(normalized, availableMemory);
  const selected = normalized.find((candidate) => candidate.name === ranked[0]!.name)!;
  const family = isCodingModel(selected) ? ', instruct/coder family' : '';
  const params = ranked[0]!.paramsB !== null ? `, ${ranked[0]!.paramsB}B parameters` : '';
  return {
    model: selected.name,
    reason: `tool-calling, ${formatGiB(selected.sizeBytes)} < ${formatGiB(availableMemory)} free RAM, balanced first-run recommendation${params}${family}`,
  };
}
