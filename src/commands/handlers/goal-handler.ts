import { armGoalMemento, disarmGoalMemento, parseLoopMementoArgs } from '../../goals/goal-memento.js';
import type { CodeBuddyClient } from '../../codebuddy/client.js';
import {
  decomposeGoal,
  formatGoalPlan,
  shouldAutoDecomposeGoal,
  type GoalPlan,
} from '../../goals/goal-decomposer.js';
import { getGoalManager } from '../../goals/goal-manager.js';
import { getSessionStore } from '../../persistence/session-store.js';
import { CommandHandlerResult } from './branch-handlers.js';
import { failureFlag } from '../slash-failure.js';
import { resetInconsistentTestFlags } from '../../agent/dev-loop/inconsistent-tests.js';
import {
  appendImplementationTestLockNotice,
  armImplementationTestLock,
  disarmImplementationTestLock,
  getImplementationTestLock,
  parseLoopInvocation,
} from '../../security/implementation-test-lock.js';

export interface GoalHandlerOptions {
  sessionKey?: string;
  client?: CodeBuddyClient | null;
  planner?: (goal: string, client: CodeBuddyClient) => Promise<GoalPlan | null>;
  /**
   * Dev-loop mode (/loop). Marks the goal `verifyGated` so the after-turn hook
   * gates a judge "done" behind the independent Verifier, and adjusts the intro
   * copy. Off ⇒ classic /goal. Status/pause/resume/clear are shared verbatim.
   */
  loopMode?: boolean;
  /** Opt-out du verrou des tests existants (/loop --allow-test-edits). */
  allowTestEdits?: boolean;
  /** Motifs du verrou. Défaut dans armImplementationTestLock. */
  testLockGlobs?: readonly string[];
  /** Racine du verrou. Défaut : process.cwd(). Les tests passent un dossier jetable. */
  testLockRoot?: string;
  /** Budget de tours imposé (/loop --memento : générations × tours + 1). Absent : défaut habituel. */
  maxTurns?: number;
}

/**
 * /goal — standing goal with judge + auto-continue loop (the Ralph loop,
 * ported from Hermes Agent).
 *
 * Forms:
 *   /goal <text>     set a new goal (replaces any old one) and start turn 1
 *   /goal | status   show current state
 *   /goal pause      halt auto-continuation, keep the goal
 *   /goal resume     restart the loop (resets the turn budget)
 *   /goal clear      discard the goal (aliases: stop, done)
 */
export async function handleGoal(
  args: string[],
  options: GoalHandlerOptions = {}
): Promise<CommandHandlerResult> {
  const arg = args.join(' ').trim();
  const lower = arg.toLowerCase();
  const mgr = getGoalManager(options.sessionKey);

  if (!arg || lower === 'status') {
    return textResult(mgr.statusLine());
  }

  if (lower === 'pause') {
    const state = mgr.pause('user-paused');
    return textResult(state ? `⏸ Goal paused: ${state.goal}` : 'No goal set.');
  }

  if (lower === 'resume') {
    const state = mgr.resume();
    if (!state) {
      return textResult('No goal to resume.');
    }
    return textResult(
      `▶ Goal resumed: ${state.goal}\n` +
        'Send any message to kick the loop off (e.g. "continue").'
    );
  }

  if (['clear', 'stop', 'done'].includes(lower)) {
    const had = mgr.hasGoal();
    mgr.clear();
    return textResult(had ? '✓ Goal cleared.' : 'No active goal.');
  }

  // Otherwise treat the arg as the goal text.
  let plan: GoalPlan | null = null;
  let planAttempted = false;
  let planError = '';
  if (options.client && shouldAutoDecomposeGoal(arg)) {
    planAttempted = true;
    try {
      plan = await (options.planner ?? decomposeGoal)(arg, options.client);
    } catch (error) {
      planError = error instanceof Error ? error.message : String(error);
    }
  }

  let state;
  try {
    state = mgr.set(arg, {
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(plan ? { goalPlan: plan } : {}),
      ...(planAttempted ? { goalPlanAttempted: true } : {}),
      ...(options.loopMode ? { verifyGated: true } : {}),
    });
    if (planAttempted && !plan && planError) {
      mgr.markGoalPlanAttempted(planError);
      state = mgr.state ?? state;
    }
  } catch (error) {
    return textResult(`Invalid goal: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Un nouvel objectif remplace le précédent. Les signalements de l'ancienne
  // boucle ne doivent pas entrer dans le juge de celle-ci. status/pause/resume
  // sont déjà sortis plus haut et gardent les signalements en cours.
  resetInconsistentTestFlags();

  if (options.loopMode) {
    if (options.allowTestEdits) disarmImplementationTestLock();
    else armImplementationTestLock(options.testLockRoot ?? process.cwd(), options.testLockGlobs);
  } else {
    disarmImplementationTestLock();
  }

  const planBlock = state.goalPlan
    ? `\n\nHermes-style task graph attached:\n${formatGoalPlan(state.goalPlan)}`
    : planError
      ? `\n\nGoal planning was skipped after an LLM planner error: ${planError}`
      : '';

  const intro = options.loopMode
    ? `⊙ Dev-loop set (${state.maxTurns}-turn budget): ${state.goal}\n` +
      'After each turn a judge checks the goal, and when it says "done" an ' +
      'INDEPENDENT Verifier reproduces the work with fresh context — the goal ' +
      'is only accepted once the Verifier CONFIRMS, so a claimed-but-unproven ' +
      'result never passes. Code Buddy keeps working until then, you pause/clear ' +
      'it, or the budget is exhausted. Use /loop status, /loop pause, /loop ' +
      'resume, /loop clear. Tip: enable auto-approval (/yolo or auto-edit) for ' +
      'unattended runs.' +
      (getImplementationTestLock()
        ? '\n\nLes tests déjà présents sont en lecture seule pendant l\'implémentation ' +
          '(opt-out : --allow-test-edits). Un test qui paraît faux se signale avec ' +
          'flag_inconsistent_test, sans le modifier.'
        : '')
    : `⊙ Goal set (${state.maxTurns}-turn budget): ${state.goal}\n` +
      'After each turn, a judge model checks if the goal is done. Code Buddy ' +
      'keeps working until it is, you pause/clear it, or the budget is ' +
      'exhausted. Use /goal status, /goal pause, /goal resume, /goal clear. ' +
      'Tip: for unattended runs, enable auto-approval (/yolo or auto-edit) so ' +
      'the loop is not blocked on confirmations.';

  return {
    handled: true,
...failureFlag(intro + planBlock),
    entry: {
      type: 'assistant',
      content: intro + planBlock,
      timestamp: new Date(),
    },
    // Kick the loop off immediately — the dispatcher feeds the goal text as
    // the first turn, then the after-turn hook drives the continuation loop.
    passToAI: true,
    prompt: appendImplementationTestLockNotice(state.goal),
  };
}

/**
 * /loop — dev-loop: same standing-goal loop as /goal, but with the independent
 * Verifier gate (a judge "done" is only accepted once the Verifier CONFIRMS).
 * The in-session counterpart of `buddy loop`. Sub-commands (status/pause/resume/
 * clear) are shared with /goal via the same GoalManager.
 */
export async function handleLoop(
  args: string[],
  options: GoalHandlerOptions = {}
): Promise<CommandHandlerResult> {
  const memento = parseLoopMementoArgs(args);
  if (memento.error) return textResult(`/loop : ${memento.error}`);
  const parsed = parseLoopInvocation(memento.args);
  if (parsed.control) {
    return handleGoal(parsed.goalArgs, { ...options, loopMode: true });
  }
  if (memento.settings && !options.sessionKey) {
    // Au premier message TUI, la sauvegarde du tour créerait une session APRÈS
    // l'objectif, qui resterait alors attaché à la clé du dossier. Fixer d'abord
    // la session pour que suivi, pause et reprise retrouvent le même objectif.
    const sessions = getSessionStore();
    if (!sessions.isEphemeral() && !sessions.getCurrentSessionId()) {
      try {
        await sessions.createSession('Memento', options.client?.getCurrentModel?.());
      } catch {
        return textResult(`❌ Impossible d'initialiser la session Memento ; aucun objectif démarré.`);
      }
    }
  }
  const result = await handleGoal(parsed.goalArgs, {
    ...options,
    loopMode: true,
    allowTestEdits: parsed.allowTestEdits,
    ...(parsed.testLockGlobs ? { testLockGlobs: parsed.testLockGlobs } : {}),
    // Memento fixe le budget, comme `buddy loop --memento` ignore --max-turns : sans cela le
    // plafond d'objectif (20 par défaut) couperait avant la dernière génération. Le +1 laisse
    // Memento constater lui-même l'épuisement et le dire.
    ...(memento.settings
      ? { maxTurns: memento.settings.maxGenerations * memento.settings.turnsPerGeneration + 1 }
      : {}),
  });
  // Un nouvel objectif sans --memento désarme un Memento précédent.
  disarmGoalMemento(options.sessionKey);
  const state = getGoalManager(options.sessionKey).state;
  if (memento.settings && state && result.passToAI) {
    await armGoalMemento({
      ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
      goalId: state.goalId,
      goal: state.goal,
      cwd: options.testLockRoot ?? process.cwd(),
      settings: memento.settings,
    });
    const line =
      `\n✦ Memento : ${memento.settings.maxGenerations} génération(s) de ` +
      `${memento.settings.turnsPerGeneration} tour(s) ; contexte neuf et carnet à chaque génération.`;
    if (result.entry) result.entry = { ...result.entry, content: `${result.entry.content}${line}` };
  }
  return result;
}

/**
 * /subgoal — extra acceptance criteria added mid-loop.
 *
 * Forms:
 *   /subgoal                show current subgoals
 *   /subgoal <text>         append a criterion
 *   /subgoal remove <n>     drop subgoal n (1-based)
 *   /subgoal clear          wipe all subgoals
 *
 * Subgoals get appended to both the judge prompt (verdict must consider
 * them) and the continuation prompt (agent sees them) on the next turn
 * boundary — no special kick needed.
 */
export async function handleSubgoal(
  args: string[],
  options: GoalHandlerOptions = {}
): Promise<CommandHandlerResult> {
  const arg = args.join(' ').trim();
  const mgr = getGoalManager(options.sessionKey);

  if (!mgr.hasGoal()) {
    return textResult('No active goal. Set one with /goal <text>.');
  }

  if (!arg) {
    return textResult(`${mgr.statusLine()}\n${mgr.renderSubgoals()}`);
  }

  const [verb, ...restTokens] = arg.split(/\s+/);
  const rest = restTokens.join(' ').trim();

  if (verb?.toLowerCase() === 'remove') {
    if (!rest) {
      return textResult('Usage: /subgoal remove <n>');
    }
    const indexToken = rest.split(/\s+/)[0] ?? '';
    const idx = Number(indexToken);
    if (!/^[1-9]\d*$/.test(indexToken) || !Number.isSafeInteger(idx)) {
      return textResult('/subgoal remove: <n> must be a positive integer (1-based index).');
    }
    try {
      const removed = mgr.removeSubgoal(idx);
      return textResult(`✓ Removed subgoal ${idx}: ${removed}`);
    } catch (error) {
      return textResult(`/subgoal remove: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (verb?.toLowerCase() === 'clear') {
    try {
      const prev = mgr.clearSubgoals();
      return textResult(prev ? `✓ Cleared ${prev} subgoal${prev !== 1 ? 's' : ''}.` : 'No subgoals to clear.');
    } catch (error) {
      return textResult(`/subgoal clear: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Otherwise — append the whole arg as a new subgoal.
  try {
    const text = mgr.addSubgoal(arg);
    const idx = mgr.state?.subgoals.length ?? 0;
    return textResult(`✓ Added subgoal ${idx}: ${text}`);
  } catch (error) {
    return textResult(`/subgoal: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function textResult(content: string): CommandHandlerResult {
  return {
    handled: true,
    ...failureFlag(content),
    entry: { type: 'assistant', content, timestamp: new Date() },
  };
}
