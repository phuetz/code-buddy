/**
 * Memento pour `/loop` en session (pendant interactif de `buddy loop --memento`).
 *
 * En session il n'y a qu'un agent : une « instance neuve » y est un contexte
 * neuf — l'hôte vide l'historique de l'agent (`clearChat`) quand
 * `GoalTurnOutcome.mementoReset` est vrai, et la relance porte le carnet.
 * Le carnet suit les mêmes règles que `buddy loop --memento` : rédigé sans
 * outils par le modèle, complété des mêmes faits de la boucle (verdicts,
 * fichiers touchés relevés par `git status`, dernière sortie du vérificateur),
 * secrets rédigés, borné, écrit sous `.codebuddy/memento/<tâche>/carnet.md`,
 * et le carnet d'une exécution précédente est archivé, jamais réinjecté.
 * Différence assumée : en session le vérificateur ne tourne que lorsque le juge
 * dit « fait », donc un tour sans vérification porte le verdict `unverified`.
 *
 * État en mémoire par clé de session : un objectif remplacé ou effacé
 * désarme Memento (le `goalId` ne correspond plus).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { CodeBuddyClient } from '../codebuddy/client.js';
import type { DevLoopAgent, DevLoopTurnEvidence, VerifierVerdict } from '../agent/dev-loop/dev-loop.js';
import { changedFilesBetween, gitStatusSnapshot } from '../agent/dev-loop/structural-gate.js';
import {
  archivePreviousNotebook,
  buildMementoInjection,
  composeMementoNotebook,
  defaultMementoNotebookWriter,
  mementoNotebookPath,
  redactMementoText,
  renderMementoFacts,
  type MementoNotebookWriter,
  type MementoSettings,
} from '../agent/dev-loop/memento.js';
import { writeFileAtomicSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

interface SessionMemento {
  goalId: string;
  goal: string;
  cwd: string;
  settings: MementoSettings;
  generation: number;
  turns: DevLoopTurnEvidence[];
  notebook: string | null;
  generationStartedAt: number;
  gitSnapshot: Map<string, string> | null;
}

const sessions = new Map<string, SessionMemento>();
const DEFAULT_KEY = '__default__';

export async function armGoalMemento(input: {
  sessionKey?: string;
  goalId: string;
  goal: string;
  cwd: string;
  settings: MementoSettings;
  now?: number;
}): Promise<void> {
  const now = input.now ?? Date.now();
  archivePreviousNotebook(mementoNotebookPath(input.cwd, input.settings.taskId ?? input.goal), now);
  const gitSnapshot = await gitStatusSnapshot(input.cwd);
  sessions.set(input.sessionKey ?? DEFAULT_KEY, {
    goalId: input.goalId,
    goal: input.goal,
    cwd: input.cwd,
    settings: input.settings,
    generation: 1,
    turns: [],
    notebook: null,
    generationStartedAt: now,
    gitSnapshot,
  });
}

export function disarmGoalMemento(sessionKey?: string): void {
  sessions.delete(sessionKey ?? DEFAULT_KEY);
}

export function getGoalMemento(sessionKey?: string): Readonly<SessionMemento> | undefined {
  return sessions.get(sessionKey ?? DEFAULT_KEY);
}

export interface GoalMementoStep {
  /** Vrai : l'hôte doit vider le contexte de l'agent avant la relance. */
  reset: boolean;
  /** Bloc à placer avant la relance (carnet), présent quand `reset`. */
  preamble?: string;
  /** Plus de génération disponible : l'hôte met l'objectif en pause. */
  exhausted?: boolean;
  message?: string;
}

/**
 * Enregistre le tour qui vient de finir et, en fin de génération, écrit le
 * carnet et demande un contexte neuf. À n'appeler que si la boucle continue.
 */
export async function advanceGoalMemento(input: {
  sessionKey?: string;
  goalId: string;
  turn: number;
  client: CodeBuddyClient | null;
  lastResponse: string;
  verdict: VerifierVerdict;
  /** Sortie du vérificateur pour ce tour (vide s'il n'a pas tourné). */
  verifyEvidence?: string;
  decisionReason: string;
  writeNotebook?: MementoNotebookWriter;
  now?: number;
}): Promise<GoalMementoStep> {
  const now = input.now ?? Date.now();
  const key = input.sessionKey ?? DEFAULT_KEY;
  const state = sessions.get(key);
  if (!state) return { reset: false };
  if (state.goalId !== input.goalId) {
    sessions.delete(key);
    return { reset: false };
  }
  const snapshot = await gitStatusSnapshot(state.cwd);
  const touchedFiles = changedFilesBetween(state.gitSnapshot, snapshot);
  state.gitSnapshot = snapshot;
  state.turns.push({
    turn: input.turn,
    summary: input.lastResponse,
    verdict: input.verdict,
    verifyEvidence: input.verifyEvidence ?? '',
    touchedFiles,
    decisionReason: input.decisionReason,
  });
  const outOfTime =
    state.settings.generationMinutes !== undefined
    && now - state.generationStartedAt >= state.settings.generationMinutes * 60_000;
  if (state.turns.length < state.settings.turnsPerGeneration && !outOfTime) return { reset: false };
  if (state.generation >= state.settings.maxGenerations) {
    sessions.delete(key);
    return {
      reset: false,
      exhausted: true,
      message: `⏸ Memento : ${state.settings.maxGenerations} génération(s) épuisée(s) sans preuve de réussite.`,
    };
  }

  const writer = input.writeNotebook ?? defaultMementoNotebookWriter;
  let modelText = '';
  let modelError: string | undefined;
  try {
    if (!input.client) throw new Error('aucun client LLM');
    const agent = { getClient: () => input.client } as unknown as DevLoopAgent;
    modelText = await writer({
      agent,
      goal: state.goal,
      generation: state.generation,
      maxGenerations: state.settings.maxGenerations,
      maxChars: state.settings.maxNotebookChars,
      turns: state.turns,
      previousNotebook: state.notebook,
    });
  } catch (error) {
    modelError = error instanceof Error ? error.message : String(error);
    logger.debug('goal memento: notebook writer failed (fallback)', { error: redactMementoText(modelError) });
  }
  const facts = renderMementoFacts(
    `Génération ${state.generation}/${state.settings.maxGenerations} : ${state.turns.length} tour(s) ; ` +
      `dernière décision : ${state.turns[state.turns.length - 1]?.decisionReason ?? '—'}`,
    state.turns,
  );
  const notebook = composeMementoNotebook({
    goal: state.goal,
    generation: state.generation,
    modelText,
    ...(modelError ? { modelError } : {}),
    facts,
    maxChars: state.settings.maxNotebookChars,
  });
  const file = mementoNotebookPath(state.cwd, state.settings.taskId ?? state.goal);
  try {
    const historyDir = path.join(path.dirname(file), 'historique');
    fs.mkdirSync(historyDir, { recursive: true });
    writeFileAtomicSync(file, notebook);
    writeFileAtomicSync(path.join(historyDir, `generation-${state.generation}.md`), notebook);
  } catch (error) {
    logger.debug('goal memento: notebook write failed (injected anyway)', { error: redactMementoText(String(error)) });
  }
  state.notebook = notebook;
  state.generation += 1;
  state.turns = [];
  state.generationStartedAt = now;
  return {
    reset: true,
    preamble: buildMementoInjection(notebook, state.generation, state.settings.maxGenerations),
    message:
      `✦ Memento : génération ${state.generation}/${state.settings.maxGenerations} — contexte neuf, ` +
      `carnet ${modelText.trim() ? 'rédigé par le modèle' : 'de repli'} (${notebook.length} caractères).`,
  };
}

export interface ParsedLoopMemento {
  args: string[];
  settings: MementoSettings | null;
  error?: string;
}

/** Retire les options `--memento*` des arguments de `/loop`. */
export function parseLoopMementoArgs(args: readonly string[]): ParsedLoopMemento {
  const rest: string[] = [];
  let enabled = false;
  const numbers: Record<string, number> = {};
  const names: Record<string, string> = {
    '--memento-turns': 'turnsPerGeneration',
    '--memento-generations': 'maxGenerations',
    '--memento-minutes': 'generationMinutes',
    '--memento-notebook-max': 'maxNotebookChars',
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--memento') {
      enabled = true;
      continue;
    }
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const field = names[flag];
    if (!field) {
      rest.push(arg);
      continue;
    }
    const raw = inline ?? args[++i];
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      return { args: rest, settings: null, error: `${flag} attend un entier positif (reçu ${JSON.stringify(raw ?? '')})` };
    }
    numbers[field] = n;
  }
  if (!enabled) return { args: rest, settings: null };
  const maxNotebookChars = numbers.maxNotebookChars ?? 4000;
  if (maxNotebookChars < 500) {
    return { args: rest, settings: null, error: `--memento-notebook-max doit valoir au moins 500 (reçu ${maxNotebookChars})` };
  }
  return {
    args: rest,
    settings: {
      turnsPerGeneration: numbers.turnsPerGeneration ?? 3,
      maxGenerations: numbers.maxGenerations ?? 4,
      maxNotebookChars,
      ...(numbers.generationMinutes !== undefined ? { generationMinutes: numbers.generationMinutes } : {}),
    },
  };
}

export function resetGoalMementosForTests(): void {
  sessions.clear();
}
