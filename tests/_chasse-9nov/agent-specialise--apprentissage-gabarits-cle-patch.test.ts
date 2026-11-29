/**
 * Chasse aux bogues du 2026-11-09 — reproduction.
 *
 * Défaut affirmé : `RepairEngine.repairFault` enregistre le résultat d'un
 * patch de gabarit sous `patch.id` (src/agent/repair/repair-engine.ts:298 et
 * :307), alors que `TemplateRepairEngine.getSuccessRate` / `getStatistics`
 * (src/agent/repair/repair-templates.ts:460-488) lisent `successCounts` sous
 * l'id du GABARIT. L'id du patch vaut `patch-${Date.now()}-…`
 * (repair-templates.ts:376) et ne porte pas l'id du gabarit : l'apprentissage
 * ne sert jamais, ni pour les statistiques ni pour l'ordre des essais.
 *
 * Ce test affirme le comportement CORRECT, sur le vrai moteur de gabarits
 * (aucun mock) et un système de fichiers en mémoire :
 *  1. chaque gabarit essayé compte une tentative dans `getStatistics()` ;
 *  2. après l'échec de tous les gabarits essayés, un second essai commence
 *     par le gabarit applicable qui n'a pas encore été essayé.
 */

import { describe, expect, it } from 'vitest';
import { createRepairEngine, type RepairEngine } from '../../src/agent/repair/repair-engine.js';
import {
  createTemplateRepairEngine,
  type TemplateRepairEngine,
} from '../../src/agent/repair/repair-templates.js';
import type { Fault, RepairResult, TestValidationResult } from '../../src/agent/repair/types.js';

// Chemin VIRTUEL : clé d'un système de fichiers en mémoire, jamais touché sur disque.
const FILE = '/proj/src/a.js';
const SOURCE = [
  'function render(items) {',
  '  const total = items.length;',
  '  return items.map((x) => x * total);',
  '}',
].join('\n');
const ERROR_OUTPUT = [
  "TypeError: Cannot read properties of undefined (reading 'map')",
  `    at render (${FILE}:3:16)`,
].join('\n');

const FAILING_TESTS: TestValidationResult = {
  success: false,
  testsRun: 1,
  testsPassed: 0,
  testsFailed: 1,
  failingTests: ['render keeps failing'],
  newFailures: [],
  regressions: [],
  duration: 0,
};

function buildEngine(): { engine: RepairEngine; templates: TemplateRepairEngine } {
  const files = new Map<string, string>([[FILE, SOURCE]]);
  const engine = createRepairEngine({ useLLM: false, maxIterations: 1, validateWithTests: true });
  engine.setExecutors({
    fileReader: async (p: string) => {
      const content = files.get(p);
      if (content === undefined) throw new Error(`ENOENT ${p}`);
      return content;
    },
    fileWriter: async (p: string, content: string) => {
      files.set(p, content);
    },
    testExecutor: async () => FAILING_TESTS,
  });
  // Champ privé en TypeScript seulement : on lit le vrai moteur de gabarits du RepairEngine.
  const templates = (engine as unknown as { templateEngine: TemplateRepairEngine }).templateEngine;
  return { engine, templates };
}

function templateCandidates(result: RepairResult): string[] {
  return result.allPatches.filter((p) => p.generatedBy === 'template').map((p) => p.explanation);
}

function onlyResult(results: RepairResult[]): RepairResult {
  expect(results).toHaveLength(1);
  const [result] = results;
  if (!result) throw new Error('aucun résultat de réparation');
  return result;
}

describe("apprentissage des gabarits de réparation (clé d'enregistrement)", () => {
  it('chaque gabarit essayé compte une tentative dans getStatistics()', async () => {
    const { engine, templates } = buildEngine();

    const result = onlyResult(await engine.repair(ERROR_OUTPUT));

    // Préconditions : le chemin « gabarit testé puis refusé » a bien été parcouru.
    expect(result.success).toBe(false);
    expect(templateCandidates(result).length).toBeGreaterThan(0);
    expect(result.candidatesTested).toBe(templateCandidates(result).length);

    const stats = [...templates.getStatistics().values()];
    const triedTemplates = stats.filter((s) => s.attempts > 0).map((s) => s.id);
    const totalAttempts = stats.reduce((sum, s) => sum + s.attempts, 0);

    expect(totalAttempts, 'tentatives comptées sous des ids de gabarit').toBe(result.candidatesTested);
    expect(triedTemplates).toHaveLength(result.candidatesTested);
  });

  it('après un échec de tous les gabarits essayés, le second essai commence par un gabarit non essayé', async () => {
    const { engine } = buildEngine();

    const first = onlyResult(await engine.repair(ERROR_OUTPUT));
    const firstTried = templateCandidates(first);

    // Précondition : plus de gabarits applicables qu'il n'en est essayé par passage,
    // sinon l'ordre ne pourrait pas révéler l'apprentissage.
    const fault: Fault = first.fault;
    const snippet = fault.location.snippet ?? SOURCE;
    const allApplicable = createTemplateRepairEngine().generatePatches(fault, snippet, 100);
    expect(firstTried.length).toBeGreaterThan(0);
    expect(allApplicable.length).toBeGreaterThan(firstTried.length);

    const second = onlyResult(await engine.repair(ERROR_OUTPUT));
    const secondTried = templateCandidates(second);

    expect(second.success).toBe(false);
    // Les gabarits déjà essayés et refusés ont un taux appris de 0 : celui qui n'a
    // jamais été essayé (taux par défaut 0,5) doit passer devant.
    expect(firstTried, 'le premier gabarit du second essai ne doit pas avoir déjà échoué').not.toContain(
      secondTried[0],
    );
  });
});
