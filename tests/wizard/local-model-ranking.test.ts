/**
 * First-run model choice (relecture « première heure », 16/10/2026).
 *
 * The wizard used to list Ollama models in `/api/tags` order — most recently
 * modified first — so "choice 1" was whatever the user pulled last. On the
 * review machine that was a 4.7B model that failed the first real coding task,
 * while a 27B model already installed passed it. Choice 1 must be the model most
 * likely to finish a coding task: declared tool calls, fits in memory, largest.
 */
import { describe, it, expect } from 'vitest';
import {
  buildLocalModelChoices,
  localModelChoiceNote,
  parseParameterSizeB,
  rankLocalModelsForCoding,
} from '../../src/wizard/local-model-ranking.js';
import type { OllamaModelCandidate } from '../../src/wizard/environment-detection.js';

const GiB = 1024 ** 3;

/** The review machine, exactly as `/api/tags` returned it (recency order). */
const REVIEW_MACHINE: OllamaModelCandidate[] = [
  { name: 'qwen3.5-4b-ctx32k:latest', sizeBytes: 3389983751, parameterSize: '4.7B', family: 'qwen35' },
  { name: 'qwen3.5:4b', sizeBytes: 3389983735, parameterSize: '4.7B', family: 'qwen35' },
  { name: 'qwen3:4b-instruct', sizeBytes: 2497293819, parameterSize: '4.0B', family: 'qwen3' },
  { name: 'qwen3.8-ctx32k:latest', sizeBytes: 17741861244, parameterSize: '27.3B', family: 'qwen35' },
  { name: 'qwen3.8:27b', sizeBytes: 17741861228, parameterSize: '27.3B', family: 'qwen35' },
  { name: 'qwen2.5:3b-instruct', sizeBytes: 1929912432, parameterSize: '3.1B', family: 'qwen2' },
  { name: 'qwen2.5:1.5b-instruct', sizeBytes: 986061892, parameterSize: '1.5B', family: 'qwen2' },
  { name: 'gemma4:12b', sizeBytes: 7556508396, parameterSize: '11.9B', family: 'gemma4' },
  { name: 'qwen2.5:7b-instruct', sizeBytes: 4683087332, parameterSize: '7.6B', family: 'qwen2' },
];

describe('parseParameterSizeB', () => {
  it('reads Ollama parameter sizes', () => {
    expect(parseParameterSizeB('27.3B')).toBe(27.3);
    expect(parseParameterSizeB('4.0B')).toBe(4);
    expect(parseParameterSizeB('137M')).toBeCloseTo(0.137);
    expect(parseParameterSizeB(undefined)).toBeNull();
    expect(parseParameterSizeB('large')).toBeNull();
  });
});

describe('rankLocalModelsForCoding', () => {
  it('prefers a medium capable model while keeping larger choices available', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    expect(ranked[0]!.name).toBe('gemma4:12b');
    // Same weights, same size: Ollama order (recency) stays the tie-break.
    expect(ranked[1]!.name).toBe('qwen3.5-4b-ctx32k:latest');
    expect(ranked.findIndex(model => model.name === 'qwen3.8-ctx32k:latest')).toBeLessThan(ranked.findIndex(model => model.name === 'qwen3.8:27b'));
  });

  it('lists models without declared tool calls last, as chat only', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    const tail = ranked.slice(-3);
    expect(tail.map((m) => m.name).sort()).toEqual(['qwen2.5:1.5b-instruct', 'qwen2.5:3b-instruct', 'qwen2.5:7b-instruct']);
    for (const model of tail) {
      expect(model.agentCapable).toBe(false);
      expect(model.hint).toMatch(/chat only/i);
    }
  });

  it('marks small tool-calling models honestly', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    const small = ranked.find((m) => m.name === 'qwen3.5-4b-ctx32k:latest')!;
    expect(small.small).toBe(true);
    expect(small.hint).toMatch(/often fails/i);
    expect(ranked[0]!.small).toBe(false);
  });

  it('does not recommend a model that does not fit in available memory', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 12 * GiB);
    expect(ranked[0]!.name).toBe('gemma4:12b');
    const big = ranked.find((m) => m.name === 'qwen3.8-ctx32k:latest')!;
    expect(big.fitsMemory).toBe(false);
    expect(ranked.indexOf(big)).toBeGreaterThan(ranked.findIndex((m) => m.name === 'qwen3:4b-instruct'));
  });

  it('falls back to the file size when Ollama gives no parameter size', () => {
    const ranked = rankLocalModelsForCoding([
      { name: 'qwen3:4b-instruct', sizeBytes: 2 * GiB },
      { name: 'qwen3.8:27b', sizeBytes: 17 * GiB },
    ], 45 * GiB);
    expect(ranked[0]!.name).toBe('qwen3:4b-instruct');
  });
});

describe('localModelChoiceNote', () => {
  it('warns about a small pick and names the stronger installed model', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    const note = localModelChoiceNote('qwen3.5-4b-ctx32k:latest', ranked);
    expect(note).toMatch(/small model \(4\.7B\)/);
    expect(note).toContain('buddy --model gemma4:12b');
    expect(note).toContain('buddy login');
  });

  it('warns that a chat-only pick cannot edit files', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    expect(localModelChoiceNote('qwen2.5:7b-instruct', ranked)).toMatch(/cannot edit files/);
  });

  it('tells a large local pick that each step can take minutes, without discouraging it', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    const note = localModelChoiceNote('qwen3.8-ctx32k:latest', ranked);
    expect(note).toMatch(/large local model \(27\.3B\)/);
    expect(note).toMatch(/minutes/);
    expect(note).not.toMatch(/fails/);
    // Delivered to every user: no figure measured on one particular machine.
    expect(note).not.toMatch(/Radeon|measured/);
  });

  it('stays silent for a mid-size pick', () => {
    const ranked = rankLocalModelsForCoding(REVIEW_MACHINE, 45 * GiB);
    expect(localModelChoiceNote('gemma4:12b', ranked)).toBe('');
  });
});

describe('buildLocalModelChoices', () => {
  it('labels choices and maps the picked label back to the model id', () => {
    const { choices, modelForChoice } = buildLocalModelChoices(REVIEW_MACHINE, 45 * GiB);
    expect(choices[0]).toMatch(/^gemma4:12b — 11\.9B/);
    expect(choices[0]).toMatch(/recommended/i);
    expect(modelForChoice(choices[0]!)).toBe('gemma4:12b');
    const last = choices[choices.length - 1]!;
    expect(last).toMatch(/chat only/i);
    expect(modelForChoice('not a label')).toBeNull();
  });
});
