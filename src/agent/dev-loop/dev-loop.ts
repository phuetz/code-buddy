import { refuseTrackedSecretExecution } from '../../security/tracked-secret-shell.js';
import { filterRunOutput } from '../../observability/run-redaction.js';
/**
 * Dev-loop — boucle de développement autonome unifiée (façon Claude Code /loop).
 *
 * Par itération : (plan) → EXECUTE (vrai agent + outils) → VERIFY (Verifier
 * indépendant, fresh-context, verdict CONFIRMED / NEEDS REVIEW) → JUDGE
 * (goal-judge) → décider continuer/arrêter. Réutilise TOUT l'existant :
 * `GoalManager` (budget de tours + décision-ladder), `judgeGoal`,
 * `decomposeGoal`, le `VerifierAgent` via `executeOn('verifier', …)`, et
 * `getCostTracker()` (budget $). Le gate Verifier est l'apport clé : un
 * « done » du juge est ANNULÉ (→ continue) tant que la vérification
 * indépendante ne CONFIRME pas — un « fait » non prouvé n'est jamais accepté.
 *
 * Le seul code neuf est cet orchestrateur ; `buddy goal` reste inchangé.
 */

import type { ChatEntry } from '../codebuddy-agent.js';
import type { CodeBuddyClient, CodeBuddyMessage, CodeBuddyTool } from '../../codebuddy/client.js';
import { decomposeGoal, shouldAutoDecomposeGoal, weakCriteriaItems } from '../../goals/goal-decomposer.js';
import { judgeGoal, type GoalJudgeFn } from '../../goals/goal-judge.js';
import { getGoalManager, resolveGoalsConfig } from '../../goals/goal-manager.js';
import type { GoalStatus } from '../../goals/goal-state.js';
import { getAgentRegistry, initializeAgentRegistry } from '../specialized/agent-registry.js';
import { getCostTracker } from '../../utils/cost-tracker.js';
import { runWindowsCommandSync } from '../../utils/child-timeout.js';
import { getShellConfiguration } from '../../utils/shell-configuration.js';
import path from 'node:path';
import { logger } from '../../utils/logger.js';
import {
  appendImplementationTestLockNotice,
  armImplementationTestLock,
  disarmImplementationTestLock,
  getImplementationTestLock,
} from '../../security/implementation-test-lock.js';
import {
  formatInconsistentTestFlags,
  resetInconsistentTestFlags,
  snapshotInconsistentTestFlags,
  withInconsistentTestFlagBlock,
  type InconsistentTestFlag,
} from './inconsistent-tests.js';
import { buildIntentGraph, intentCriterionIds } from '../../goals/intent-graph.js';
import {
  ProofLedger,
  type AppendProofInput,
  type CriterionProofResult,
  type ProofRecord,
  type ProofRecorder,
} from '../../goals/proof-ledger.js';
import {
  ProvenOutcomeStore,
} from '../../goals/proven-outcome-memory.js';
import { proposeLessonFromProvenOutcome } from '../../goals/proven-outcome-lessons.js';
import {
  changedFilesBetween,
  formatStructuralEvidence,
  gitStatusSnapshot,
  structuralCheck,
} from './structural-gate.js';

export type VerifierVerdict = 'CONFIRMED' | 'NEEDS REVIEW' | 'unverified';

/** Tranche de CodeBuddyAgent dont la boucle a besoin — injectable pour les tests. */
export interface DevLoopAgent {
  processUserMessage(input: string): Promise<ChatEntry[]>;
  getClient(): CodeBuddyClient;
  executeToolByName(
    name: string,
    params?: Record<string, unknown>,
  ): Promise<{ success: boolean; output?: string; error?: string }>;
}

/** Résultat d'une vérification indépendante. */
export interface VerifyOutcome {
  verdict: VerifierVerdict;
  evidence: string;
  /** Optional per-criterion verdicts from a capable verifier. */
  criterionResults?: CriterionProofResult[];
}

/** Seam de vérification — injectable pour tester le gate sans le vrai registry. */
export type DevLoopVerifier = (ctx: {
  agent: DevLoopAgent;
  goal: string;
  evidence: string;
  criteria?: Array<{ id: string; title: string }>;
}) => Promise<VerifyOutcome>;

export interface DevLoopOptions {
  maxTurns?: number;
  /** Budget coût session en USD. Dépassé → pause propre. Absent → pas de borne coût. */
  budgetUsd?: number;
  judgeModel?: string;
  judgeClient?: CodeBuddyClient;
  /** Désactiver la décomposition en plan (défaut: auto sur objectifs complexes). */
  noPlan?: boolean;
  /** Désactiver le gate Verifier (retombe sur la boucle juge-seule, comme `goal`). */
  noVerify?: boolean;
  /**
   * Désactiver la couche structurelle zéro-LLM (fichiers vides, marqueurs de
   * conflit, placeholders d'omission, JSON invalide sur les fichiers touchés
   * par le tour). Active seulement quand `cwd` est fourni (la boucle possède
   * ce working tree) ; s'abstient d'elle-même hors dépôt git.
   */
  noStructural?: boolean;
  /**
   * Working tree possédé par la boucle — requis pour activer la couche
   * structurelle (turn-delta git). Absent ⇒ pas de checks structurels
   * (contextes embarqués/tests où le tree ne appartient pas au tour).
   */
  cwd?: string;
  /** Override du vérificateur (tests) ; défaut = Verifier agent via le registry. */
  verify?: DevLoopVerifier;
  /** Lecteur de coût session (tests) ; défaut = getCostTracker. */
  currentCostUsd?: () => number;
  /** Inject/disable durable proof recording. Defaults on for real cwd-owned runs. */
  proofRecorder?: ProofRecorder | false;
  /** Inject/disable proof-gated outcome memory. Defaults on for cwd-owned runs. */
  outcomeStore?: ProvenOutcomeStore | false;
  /** Propose a review-gated lesson after a proven outcome (default true). */
  promoteOutcomeToLesson?: boolean;
  /**
   * Opt-out du verrou des tests existants pendant l'exécution.
   * Défaut : verrouillé, même avec `--no-verify`.
   */
  allowTestEdits?: boolean;
  /** Motifs du verrou. Défaut : tests/**, **\/*.test.*, **\/*.spec.* */
  testLockGlobs?: readonly string[];
  onMessage?: (text: string) => void;
  /**
   * Texte préfixé au PREMIER tour seulement (Memento : carnet de la génération
   * précédente). Le juge et le vérificateur lisent toujours l'objectif seul.
   */
  firstTurnPreamble?: string;
  /** Observateur des preuves de chaque tour (Memento : matière du carnet). */
  onTurnEvidence?: (info: DevLoopTurnEvidence) => void;
  /** Durée maximale de la boucle, vérifiée entre deux tours (Memento : durée d'une génération). */
  maxDurationMs?: number;
  /** Horloge (tests). Défaut : Date.now. */
  now?: () => number;
  /**
   * Le vérificateur indépendant décide seul du « done » : la porte de preuve du
   * juge (champ `evidence` exigé) n'est pas ajoutée. Posé par Memento ; absent,
   * le juge reçoit `verifyGated` comme avant.
   */
  verifierOwnsDone?: boolean;
}

/** Ce qu'un tour a produit, tel que la boucle l'a vu. */
export interface DevLoopTurnEvidence {
  turn: number;
  summary: string;
  verdict: VerifierVerdict;
  verifyEvidence: string;
  touchedFiles: string[];
  decisionReason: string;
}

export interface DevLoopResult {
  status: GoalStatus | 'unknown';
  turnsUsed: number;
  lastReason?: string;
  /** Raison de la pause (budget de tours, coût, blocage…). Absent si non en pause. */
  pausedReason?: string;
  lastVerifierVerdict: VerifierVerdict;
  costUsd: number;
  outcomeId?: string;
  lessonCandidateId?: string;
  /** Signalements flag_inconsistent_test émis pendant la boucle. Absent si vide. */
  inconsistentTests?: InconsistentTestFlag[];
}

const TOOL_RESULT_SNIPPET_CHARS = 1600;

/** Résume un tour en évidences (assistant + [tool:x success|error]) pour le juge. */
function summarizeTurn(entries: ChatEntry[]): string {
  const parts: string[] = [];
  let hasToolResult = false;
  for (const e of entries) {
    if (e.type === 'assistant' && e.content.trim()) {
      parts.push(e.content.trim());
      continue;
    }
    if (e.type !== 'tool_result') continue;
    hasToolResult = true;
    const out = (e.toolResult?.success ? e.toolResult.output : e.toolResult?.error) ?? e.content;
    const s = String(out ?? '').trim();
    if (!s) continue;
    const name = e.toolCall?.function?.name ?? 'tool';
    const status = e.toolResult ? (e.toolResult.success ? 'success' : 'error') : 'result';
    const snippet = s.length > TOOL_RESULT_SNIPPET_CHARS ? `${s.slice(0, TOOL_RESULT_SNIPPET_CHARS)}... [truncated]` : s;
    parts.push(`[tool:${name} ${status}]\n${snippet}`);
  }
  const summary = parts.join('\n\n');
  return summary && !hasToolResult ? `[tool evidence: none]\n\n${summary}` : summary;
}

/**
 * Vérification indépendante via le VerifierAgent (fresh context, oracles réels).
 * Utilise le MÊME bridge llmCall/executeTool que codebuddy-agent.ts câble pour
 * le tool `verify` (client de l'agent + executeToolByName). Fail-open : toute
 * erreur → 'unverified' (ne bloque jamais, mais ne CONFIRME pas non plus).
 */
export const defaultDevLoopVerifier: DevLoopVerifier = async ({ agent, goal, evidence, criteria = [] }) => {
  try {
    const registry = getAgentRegistry();
    if (registry.getAll().length === 0) await initializeAgentRegistry();
    const instruction =
      `Verify that this goal is FULLY achieved by the work just done. ` +
      `Reproduce and run real oracles; show raw evidence.\n\nGoal:\n${goal}\n\n` +
      (criteria.length > 0
        ? `Acceptance criteria:\n${criteria.map((criterion) => `- ${criterion.id}: ${criterion.title}`).join('\n')}\n\n`
        : '') +
      `Agent's turn evidence:\n${evidence.slice(0, 3000)}\n\n${formatInconsistentTestFlags(snapshotInconsistentTestFlags())}\n\n` +
      `End with one machine-readable line: CRITERIA_JSON: ` +
      `[{"criterionId":"<exact id>","status":"passed|failed|unknown","evidence":"short oracle result"}].`;
    const result = await registry.executeOn('verifier', {
      action: 'verify',
      params: {
        instruction,
        llmCall: async (messages: unknown, tools: unknown) => {
          const resp = await agent.getClient().chat(messages as CodeBuddyMessage[], tools as CodeBuddyTool[]);
          const msg = resp.choices?.[0]?.message;
          return { content: msg?.content ?? '', tool_calls: msg?.tool_calls ?? [] };
        },
        executeTool: async (name: string, args: Record<string, unknown>) => {
          const r = await agent.executeToolByName(name, args);
          return { success: r.success, output: r.output, error: r.error };
        },
        getSessionCost: () => getCostTracker().getReport().sessionCost,
      },
    });
    if (!result.success) return { verdict: 'unverified', evidence: result.error ?? 'verifier failed' };
    const verdict: VerifierVerdict = (result.metadata?.verdict as string) === 'CONFIRMED' ? 'CONFIRMED' : 'NEEDS REVIEW';
    const output = result.output ?? '';
    const criterionResults = parseVerifierCriterionResults(output, criteria);
    return {
      verdict,
      evidence: output,
      ...(criterionResults.length > 0 ? { criterionResults } : {}),
    };
  } catch (error) {
    logger.debug('dev-loop verifier failed (fail-open)', { error: String(error) });
    return { verdict: 'unverified', evidence: String(error) };
  }
};

/**
 * Deterministic verification gate from a shell command: exit 0 ⇒ CONFIRMED,
 * anything else ⇒ NEEDS REVIEW. The cheap, hermetic, $0 alternative to the LLM
 * VerifierAgent — ideal for "make the tests pass" / CI-style loops where "done"
 * literally means a command succeeds (`buddy loop … --verify-cmd "npm test"`).
 * Ignores the goal/evidence context on purpose: the command IS the oracle.
 */
export function makeShellVerifier(
  command: string,
  opts: { cwd?: string; timeoutMs?: number } = {},
): DevLoopVerifier {
  return async () => {
    try {
      const { spawnSync } = await import('child_process');
      const refusal = await refuseTrackedSecretExecution(opts.cwd);
      if (refusal) return { verdict: 'NEEDS REVIEW', evidence: refusal.error };
      const shellConfiguration = getShellConfiguration();
      const args = [...shellConfiguration.argsPrefix, command];
      const options = {
        cwd: opts.cwd ?? process.cwd(),
        encoding: 'utf-8' as const,
        timeout: opts.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
      };
      const r = process.platform === 'win32'
        ? runWindowsCommandSync(shellConfiguration.executable, args, options)
        : spawnSync(shellConfiguration.executable, args, options);
      const tail = filterRunOutput(`${r.stdout ?? ''}${r.stderr ?? ''}`).slice(-2000);
      const ok = !r.error && r.status === 0;
      return {
        verdict: ok ? 'CONFIRMED' : 'NEEDS REVIEW',
        evidence: `$ ${command}\n(exit ${r.status ?? 'null'}${r.error ? `, error: ${r.error.message}` : ''})\n${tail}`,
      };
    } catch (error) {
      // A spawn failure is not proof of success — fail closed to NEEDS REVIEW.
      return { verdict: 'NEEDS REVIEW', evidence: `verify-cmd failed to spawn: ${String(error)}` };
    }
  };
}

/** Parse the verifier's explicit final criterion line without trusting prose. */
export function parseVerifierCriterionResults(
  evidence: string,
  criteria: Array<{ id: string; title: string }>,
): CriterionProofResult[] {
  const line = evidence
    .split('\n')
    .reverse()
    .find((candidate) => candidate.trim().startsWith('CRITERIA_JSON:'));
  if (!line) return [];
  try {
    const raw = line.slice(line.indexOf(':') + 1).trim();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const knownIds = new Set(criteria.map((criterion) => criterion.id));
    const results = new Map<string, CriterionProofResult>();
    for (const value of parsed) {
      if (!value || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      const criterionId = typeof record.criterionId === 'string' ? record.criterionId.trim() : '';
      const status = record.status;
      if (!knownIds.has(criterionId) || !['passed', 'failed', 'unknown'].includes(String(status))) continue;
      results.set(criterionId, {
        criterionId,
        status: status as CriterionProofResult['status'],
        ...(typeof record.evidence === 'string' && record.evidence.trim()
          ? { evidence: record.evidence.trim().slice(0, 500) }
          : {}),
      });
    }
    return [...results.values()];
  } catch {
    return [];
  }
}

/**
 * Drive the unified dev-loop headlessly on an in-process agent.
 * Sets the goal, (optionally) decomposes it, then per iteration:
 * execute → verify (gate) → judge → decide, until done/budget/stagnation.
 */
export async function runDevLoop(
  agent: DevLoopAgent,
  goalText: string,
  options: DevLoopOptions = {},
): Promise<DevLoopResult> {
  const previousTestLock = getImplementationTestLock();
  if (options.allowTestEdits) {
    disarmImplementationTestLock();
  } else {
    armImplementationTestLock(path.resolve(options.cwd ?? process.cwd()), options.testLockGlobs);
  }
  resetInconsistentTestFlags();
  try {
    return await runDevLoopUnlocked(agent, goalText, options);
  } finally {
    if (previousTestLock) {
      armImplementationTestLock(previousTestLock.root, previousTestLock.patterns);
    } else {
      disarmImplementationTestLock();
    }
  }
}

async function runDevLoopUnlocked(
  agent: DevLoopAgent,
  goalText: string,
  options: DevLoopOptions = {},
): Promise<DevLoopResult> {
  const cfg = resolveGoalsConfig();
  const emit = options.onMessage ?? (() => {});
  const judgeClient = options.judgeClient ?? agent.getClient();
  const judgeModel = options.judgeModel || cfg.judgeModel;
  const verify = options.verify ?? defaultDevLoopVerifier;
  const readCost = options.currentCostUsd ?? (() => getCostTracker().getReport().sessionCost);

  const manager = getGoalManager();
  const state = manager.set(goalText, {
    ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    verifyGated: !options.noVerify,
  });
  const proofRecorder = options.proofRecorder === false
    ? null
    : options.proofRecorder
      ?? (options.cwd && process.env.NODE_ENV !== 'test'
        ? new ProofLedger(state.goalId, { artifactRoot: options.cwd })
        : null);
  const recordedProofs: ProofRecord[] = [];
  const recordProof = (input: AppendProofInput): void => {
    const record = proofRecorder?.append(input);
    if (record) recordedProofs.push(record);
  };
  emit(`⊙ Dev-loop démarrée (budget ${state.maxTurns} tours${options.budgetUsd ? `, $${options.budgetUsd}` : ''}) : ${state.goal}`);

  // Plan (itération 0) — réutilise goal-decomposer, best-effort.
  if (!options.noPlan && shouldAutoDecomposeGoal(goalText)) {
    try {
      const plan = await decomposeGoal(goalText, agent.getClient(), judgeModel ? { model: judgeModel } : {});
      if (plan) {
        manager.attachGoalPlan(plan);
        const weak = weakCriteriaItems(plan);
        emit(
          `↳ Plan : ${plan.tasks.length} tâche(s)` +
            (weak.length
              ? ` (⚠ ${weak.length} sans critère vérifiable malgré réparation : ${weak.map((w) => w.id).join(', ')})`
              : ''),
        );
      }
    } catch (error) {
      logger.debug('dev-loop decompose failed (fail-open)', { error: String(error) });
    }
  }

  const now = options.now ?? Date.now;
  const startedAt = now();
  let prompt = options.firstTurnPreamble ? `${options.firstTurnPreamble}\n\n${state.goal}` : state.goal;
  let lastVerifierVerdict: VerifierVerdict = 'unverified';
  let lastVerifyEvidence = '';
  const structuralCwd =
    !options.noVerify && !options.noStructural ? options.cwd : undefined;
  const maxIterations = state.maxTurns + 1;

  for (let i = 0; i < maxIterations; i++) {
    // A verdict belongs to the turn that produced it, never to the next turn.
    lastVerifierVerdict = 'unverified';
    lastVerifyEvidence = '';
    // 1) EXECUTE (snapshot git avant/après pour la couche structurelle)
    const preStatus = structuralCwd ? await gitStatusSnapshot(structuralCwd) : null;
    let entries: ChatEntry[];
    try {
      entries = await agent.processUserMessage(appendImplementationTestLockNotice(prompt));
    } catch (error) {
      // A stalled/thrown turn must never look like success: pause with the
      // raw error so `buddy loop` can exit 1 instead of vanishing.
      const reason = error instanceof Error ? error.message : String(error);
      logger.debug('dev-loop turn failed', { error: reason });
      manager.pause(`turn error: ${reason}`);
      emit(`⏸ Dev-loop en pause — erreur du tour : ${reason}`);
      break;
    }
    const failedTurn = entries.find(entry => entry.turnError !== undefined);
    if (failedTurn) {
      manager.pause(`turn error: ${failedTurn.turnError}`);
      emit(`Dev-loop paused — turn failed: ${failedTurn.turnError}`);
      break;
    }
    const turnSummary = summarizeTurn(entries);
    if (!turnSummary.trim()) {
      manager.pause('empty response (nothing to evaluate)');
      emit("⏸ Dev-loop en pause — l'agent n'a produit aucune réponse évaluable.");
      break;
    }

    // 2a) VERIFY — couche structurelle zéro-LLM d'abord (jarvis-OS layer 1) :
    // un défaut indiscutable (fichier vide, conflit, omission, JSON cassé) sur
    // un fichier touché par le tour ⇒ NEEDS REVIEW direct, sans payer le
    // Verifier LLM. S'abstient hors dépôt git (snapshots null).
    let structuralEvidence: string | null = null;
    let touchedFiles: string[] = [];
    if (structuralCwd && turnSummary.trim()) {
      touchedFiles = changedFilesBetween(preStatus, await gitStatusSnapshot(structuralCwd));
      if (touchedFiles.length > 0) {
        const issues = await structuralCheck(structuralCwd, touchedFiles);
        if (issues.length > 0) structuralEvidence = formatStructuralEvidence(issues);
      }
    }

    // 2b) VERIFY (indépendant) — gate le « done ».
    let evidence = turnSummary;
    const graph = manager.state ? buildIntentGraph(manager.state) : null;
    const criteria = graph?.nodes
      .filter((node) => node.kind === 'criterion')
      .map((node) => ({ id: node.id, title: node.title })) ?? [];
    let criterionResults: CriterionProofResult[] = [];
    if (structuralEvidence) {
      lastVerifierVerdict = 'NEEDS REVIEW';
      lastVerifyEvidence = withInconsistentTestFlagBlock(
        `Défauts structurels détectés (vérification déterministe) :\n${structuralEvidence}`,
      );
      emit(`🔎 Verifier : NEEDS REVIEW (structurel, sans LLM)`);
      evidence = `${turnSummary}\n\n[Verifier verdict: NEEDS REVIEW]\n${lastVerifyEvidence.slice(0, 2000)}`;
      criterionResults = criteria.map((criterion) => ({
        criterionId: criterion.id,
        status: 'unknown',
        evidence: 'Structural verifier rejected the turn before criterion validation.',
      }));
    } else if (!options.noVerify && turnSummary.trim()) {
      const v = await verify({
        agent,
        goal: state.goal,
        evidence: withInconsistentTestFlagBlock(turnSummary),
        criteria,
      });
      lastVerifierVerdict = v.verdict;
      lastVerifyEvidence = withInconsistentTestFlagBlock(v.evidence);
      criterionResults = v.criterionResults?.length
        ? v.criterionResults
        : criteria.map((criterion) => ({
            criterionId: criterion.id,
            status: v.verdict === 'CONFIRMED' ? 'passed' : 'unknown',
            evidence: v.verdict === 'CONFIRMED'
              ? 'Overall independent verifier confirmed every criterion.'
              : 'Verifier did not provide a granular criterion verdict.',
          }));
      emit(`🔎 Verifier : ${v.verdict}`);
      evidence = `${turnSummary}\n\n[Verifier verdict: ${v.verdict}]\n${v.evidence.slice(0, 2000)}`;
    }

    if (!options.noVerify && (structuralEvidence || turnSummary.trim())) {
      recordProof({
        turn: (manager.state?.turnsUsed ?? i) + 1,
        kind: 'verification',
        status:
          lastVerifierVerdict === 'CONFIRMED'
            ? 'pass'
            : lastVerifierVerdict === 'NEEDS REVIEW'
              ? 'fail'
              : 'unknown',
        assurance: structuralEvidence ? 'deterministic' : 'independent',
        summary: structuralEvidence
          ? 'Structural verifier rejected the turn.'
          : `Independent verifier returned ${lastVerifierVerdict}.`,
        evidence: lastVerifyEvidence,
        criterionIds: criteria.map((criterion) => criterion.id),
        criterionResults,
        artifacts: touchedFiles,
        sessionKey: manager.sessionKey,
        source: 'buddy-loop',
      });
    }

    // 3) JUDGE — un « done » du juge est ANNULÉ tant que le Verifier n'a pas CONFIRMED.
    const gatedJudge: GoalJudgeFn = async (params) => {
      const base = await judgeGoal(judgeClient, {
        ...params,
        // Memento : un seul garde-fou pour « done », le vérificateur (comme goal-loop.ts
        // pour /loop). Sans l'option, le juge garde sa porte de preuve.
        ...(options.verifierOwnsDone && !options.noVerify ? { verifyGated: false } : {}),
        ...(judgeModel ? { model: judgeModel } : {}),
        maxTokens: cfg.judgeMaxTokens,
        timeoutMs: cfg.judgeTimeoutMs,
      });
      if (!options.noVerify && base.verdict === 'done' && lastVerifierVerdict !== 'CONFIRMED') {
        return {
          verdict: 'continue',
          reason: `verification not CONFIRMED (verifier=${lastVerifierVerdict}); judge said done (${base.reason})`,
          parseFailed: false,
        };
      }
      return base;
    };

    const decision = await manager.evaluateAfterTurn(
      withInconsistentTestFlagBlock(evidence.trim() || turnSummary),
      { judge: gatedJudge },
    );
    if (decision.message) emit(decision.message);
    const currentState = manager.state;
    const completedCriteria =
      decision.verdict === 'done' && currentState
        ? intentCriterionIds(buildIntentGraph(currentState))
        : [];
    recordProof({
      turn: currentState?.turnsUsed ?? i + 1,
      kind: 'decision',
      status: decision.verdict === 'done' ? 'pass' : decision.verdict === 'continue' ? 'fail' : 'unknown',
      assurance:
        !options.noVerify && lastVerifierVerdict === 'CONFIRMED' ? 'independent' : 'judge',
      summary: decision.reason,
      evidence,
      criterionIds: completedCriteria,
      artifacts: touchedFiles,
      sessionKey: manager.sessionKey,
      source: 'buddy-loop',
    });
    options.onTurnEvidence?.({
      turn: currentState?.turnsUsed ?? i + 1,
      summary: turnSummary,
      verdict: lastVerifierVerdict,
      verifyEvidence: lastVerifyEvidence,
      touchedFiles,
      decisionReason: decision.reason,
    });

    // 4) BUDGET COÛT — stop-condition indépendante du budget de tours.
    if (options.budgetUsd !== undefined && readCost() >= options.budgetUsd) {
      manager.pause(`cost budget exhausted ($${readCost().toFixed(4)}/$${options.budgetUsd})`);
      emit(`⏸ Dev-loop en pause — budget coût atteint ($${readCost().toFixed(4)}).`);
      break;
    }

    // Un test contradictoire signalé et une vérification échouée ne se
    // corrigent pas en réécrivant le test (il est en lecture seule). Continuer
    // jusqu'au budget ne fait que rejouer le même échec. Un signalement seul,
    // ou un NEEDS REVIEW sans signalement, ne s'arrête pas ici.
    if (
      !options.noVerify
      && lastVerifierVerdict === 'NEEDS REVIEW'
      && snapshotInconsistentTestFlags().length > 0
      && manager.state?.status === 'active'
    ) {
      manager.pause('blocked: test incohérent signalé et vérification non confirmée');
      emit(
        '⏸ Dev-loop bloquée — un test existant a été signalé incohérent et la vérification a échoué. '
        + 'La boucle s\'arrête au lieu d\'épuiser le budget.',
      );
      break;
    }
    if (!decision.shouldContinue || !decision.continuationPrompt) break;
    if (options.maxDurationMs !== undefined && now() - startedAt >= options.maxDurationMs) {
      const minutes = Math.round((now() - startedAt) / 60_000);
      manager.pause(`time limit reached (${minutes} min)`);
      emit(`⏸ Dev-loop en pause — durée maximale atteinte (${minutes} min).`);
      break;
    }
    prompt = decision.continuationPrompt;
    // Réinjection des échecs de vérification : le tour suivant reçoit ce qui a
    // été refusé et pourquoi (sinon le continuation prompt générique ne porte
    // que l'objectif, et l'agent peut re-déclarer « fait » sans corriger).
    if (lastVerifierVerdict === 'NEEDS REVIEW' && lastVerifyEvidence.trim()) {
      prompt +=
        `\n\n[Vérification indépendante NON confirmée — corrige d'abord ces points, ` +
        `preuves à l'appui :]\n${lastVerifyEvidence.slice(0, 1500)}`;
    }
  }

  const inconsistentTests = snapshotInconsistentTestFlags();
  if (inconsistentTests.length > 0) {
    emit(formatInconsistentTestFlags(inconsistentTests));
  }
  const final = manager.state;
  let outcomeId: string | undefined;
  let lessonCandidateId: string | undefined;
  if (final?.status === 'done' && options.cwd && recordedProofs.length > 0 && options.outcomeStore !== false) {
    try {
      const outcomeStore = options.outcomeStore ?? new ProvenOutcomeStore();
      const captured = outcomeStore.capture({
        state: final,
        graph: buildIntentGraph(final),
        proofs: recordedProofs,
        source: 'buddy-loop',
        sessionKey: manager.sessionKey,
      });
      if (captured.outcome) {
        outcomeId = captured.outcome.id;
        emit(`◉ Outcome prouvé mémorisé : ${outcomeId} (confiance ${captured.outcome.trustScore.toFixed(2)}).`);
        if (options.promoteOutcomeToLesson !== false) {
          const proposed = proposeLessonFromProvenOutcome(captured.outcome, options.cwd);
          lessonCandidateId = proposed.candidate.id;
          outcomeStore.linkLessonCandidate(captured.outcome.id, lessonCandidateId);
          emit(`↳ Candidat de leçon ${lessonCandidateId} en attente de revue humaine.`);
        }
      }
    } catch (error) {
      logger.debug('dev-loop proven outcome capture failed (non-fatal)', { error: String(error) });
    }
  }
  return {
    status: final?.status ?? 'unknown',
    turnsUsed: final?.turnsUsed ?? 0,
    ...(final?.lastReason ? { lastReason: final.lastReason } : {}),
    ...(final?.status === 'paused' && final.pausedReason ? { pausedReason: final.pausedReason } : {}),
    lastVerifierVerdict,
    costUsd: readCost(),
    ...(outcomeId ? { outcomeId } : {}),
    ...(lessonCandidateId ? { lessonCandidateId } : {}),
    ...(inconsistentTests.length > 0 ? { inconsistentTests } : {}),
  };
}
