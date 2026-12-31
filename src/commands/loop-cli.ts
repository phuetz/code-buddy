/**
 * buddy loop — boucle de développement autonome (façon Claude Code /loop).
 *
 * Poursuit un objectif de dev par itérations : plan → exécute → VÉRIFIE
 * (Verifier indépendant) → juge → décide continuer/arrêter, jusqu'à ce que ce
 * soit prouvé fait, que le budget (tours ou coût $) soit atteint, ou que la
 * boucle stagne. Surcouche mince sur `runDevLoop` — réutilise le juge, le
 * budget de tours et la décision-ladder de `buddy goal`, en ajoutant le gate
 * Verifier (« done » refusé tant que la vérification indépendante ne CONFIRME
 * pas) et un budget de coût.
 *
 * Usage :
 *   buddy loop "Corrige tous les tests qui échouent dans tests/auth/"
 *   buddy loop "Ship la feature X" --max-turns 10 --budget 2 --no-verify
 *   buddy loop "Corrige le bug Y" --memento --memento-turns 3 --memento-generations 4
 *
 * Exit codes : 0 = objectif atteint (vérifié), 1 = pause (budget/juge) ou erreur.
 */

import { Command, InvalidArgumentError } from 'commander';
import * as fs from 'fs';
import { resolveCommandProvider } from './llm-provider-resolution.js';
import { applyRequestedPermissionMode } from './apply-permission-mode.js';
import {
  parsePositiveIntegerOption,
  prepareGoalCliWorkspace,
  resolveGoalCliJudgeModel,
  resolveGoalCliMaxToolRounds,
  resolveLocalGoalActorSystemPrompt,
  shouldUseLocalGoalActorPrompt,
} from './goal-cli.js';
import type { DevLoopResult } from '../agent/dev-loop/dev-loop.js';
import type { MementoSettings } from '../agent/dev-loop/memento.js';
import type { GoalJudgeProviderInfo } from '../goals/goal-judge-client.js';

function parsePositiveFloatOption(value: string, optionName: string): number {
  const trimmed = value.trim();
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw new InvalidArgumentError(
      `${optionName} must be a positive number (received ${JSON.stringify(trimmed)})`,
    );
  }
  return n;
}

/** Pre-parse numeric guard (mirrors goal's, adds --budget). */
export function validateLoopCommandNumericOptions(argv: readonly string[]): void {
  const intOpts = new Set([
    '--max-turns',
    '--max-tool-rounds',
    '--memento-turns',
    '--memento-generations',
    '--memento-minutes',
    '--memento-notebook-max',
  ]);
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === '--') break;
    if (intOpts.has(arg)) {
      const value = argv[i + 1];
      if (value !== undefined) parsePositiveIntegerOption(value, arg);
      i++;
      continue;
    }
    if (arg === '--budget') {
      const value = argv[i + 1];
      if (value !== undefined) parsePositiveFloatOption(value, arg);
      i++;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    if (eqIndex <= 0) continue;
    const name = arg.slice(0, eqIndex);
    if (intOpts.has(name)) parsePositiveIntegerOption(arg.slice(eqIndex + 1), name);
    else if (name === '--budget') parsePositiveFloatOption(arg.slice(eqIndex + 1), name);
  }
}

/**
 * Réglages Memento depuis les options de `buddy loop`. `null` sans `--memento` :
 * la boucle ordinaire reste alors exactement celle d'avant.
 */
export function resolveMementoCliSettings(options: {
  memento?: boolean;
  mementoTurns?: number;
  mementoGenerations?: number;
  mementoMinutes?: number;
  mementoNotebookMax?: number;
  mementoTask?: string;
}): MementoSettings | null {
  if (options.memento !== true) return null;
  const notebookMax = options.mementoNotebookMax ?? 4000;
  if (notebookMax < 500) {
    throw new InvalidArgumentError(`--memento-notebook-max must be at least 500 (received ${notebookMax})`);
  }
  return {
    turnsPerGeneration: options.mementoTurns ?? 3,
    maxGenerations: options.mementoGenerations ?? 4,
    maxNotebookChars: notebookMax,
    ...(options.mementoMinutes !== undefined ? { generationMinutes: options.mementoMinutes } : {}),
    ...(options.mementoTask?.trim() ? { taskId: options.mementoTask.trim() } : {}),
  };
}

/** Exit 0 only when the goal is done AND (no-verify, or independent verifier CONFIRMED). */
export function loopRunSucceeded(
  result: Pick<DevLoopResult, 'status' | 'lastVerifierVerdict'>,
  noVerify: boolean,
): boolean {
  if (result.status !== 'done') return false;
  if (noVerify) return true;
  return result.lastVerifierVerdict === 'CONFIRMED';
}

/**
 * Local Ollama advertises 262k context for qwen3.8* but serving that KV cache
 * stalls the first token past the 120s stream guard — `buddy loop` then
 * vanished with exit 0. Cap unless the operator already set CODEBUDDY_MAX_CONTEXT.
 */
export function applyLocalLoopContextCap(provider: GoalJudgeProviderInfo): void {
  if (process.env.CODEBUDDY_MAX_CONTEXT?.trim()) return;
  if (!shouldUseLocalGoalActorPrompt(provider)) return;
  process.env.CODEBUDDY_MAX_CONTEXT = '32768';
}

function writeLoopLine(text: string): void {
  try {
    fs.writeSync(1, `${text.endsWith('\n') ? text : `${text}\n`}`);
  } catch {
    console.log(text);
  }
}

export function createLoopCommand(): Command {
  return new Command('loop')
    .description(
      'Autonomous development loop: plan → execute → verify → judge → decide, until verified done or budget exhausted',
    )
    .argument('<goal>', 'Development goal to achieve')
    .option(
      '--max-turns <n>',
      'Maximum turns (default 20, or goals.maxTurns)',
      value => parsePositiveIntegerOption(value, '--max-turns'),
    )
    .option('--budget <usd>', 'Session cost budget in USD (pause when exceeded)', value =>
      parsePositiveFloatOption(value, '--budget'),
    )
    .option('--judge-model <model>', 'Judge model (default: session model)')
    .option(
      '--verify-cmd <shell>',
      'Deterministic verification (exit 0 = CONFIRMED) instead of the LLM Verifier, e.g. "npm test"',
    )
    .option('--no-verify', 'Disable the independent Verifier (judge-only loop)')
    .option(
      '--no-structural',
      'Disable structural checks (empty files/conflicts/omissions/JSON) before the Verifier',
    )
    .option('--no-plan', 'Disable plan decomposition')
    .option(
      '--allow-test-edits',
      'Allow editing existing tests during execution (default: read-only)',
    )
    .option(
      '--test-lock-globs <csv>',
      'Comma-separated read-only test patterns (default: tests/**,**/*.test.*,**/*.spec.*)',
    )
    .option(
      '--memento',
      'Memento mode: start a fresh agent for each generation with the previous notebook',
    )
    .option(
      '--memento-turns <n>',
      'Memento: turns per generation (default: 3)',
      value => parsePositiveIntegerOption(value, '--memento-turns'),
    )
    .option(
      '--memento-generations <n>',
      'Memento: maximum number of generations (default: 4)',
      value => parsePositiveIntegerOption(value, '--memento-generations'),
    )
    .option(
      '--memento-minutes <n>',
      'Memento: maximum generation duration in minutes (checked between turns)',
      value => parsePositiveIntegerOption(value, '--memento-minutes'),
    )
    .option(
      '--memento-notebook-max <chars>',
      'Memento: maximum notebook length in characters (default: 4000)',
      value => parsePositiveIntegerOption(value, '--memento-notebook-max'),
    )
    .option('--memento-task <name>', 'Memento: hashed identifier for .codebuddy/memento/tache-<hash>/ (default: hashed objective)')
    .option('-m, --model <model>', 'Override the agent model for this run')
    // `--permission-mode` existe sur le programme principal, mais Commander n'accepte une
    // option globale qu'AVANT la sous-commande : `buddy loop … --permission-mode acceptEdits`
    // échouait sur « unknown option », sans dire où la placer. Or c'est précisément sur une
    // boucle autonome qu'on veut préciser la posture, et la forme naturelle est de la mettre
    // après l'objectif. On l'accepte donc ici aussi ; la forme globale continue de marcher.
    .option(
      '--permission-mode <mode>',
      'permission mode: default, plan, acceptEdits, dontAsk, bypassPermissions',
    )
    .option(
      '--max-tool-rounds <n>',
      'Maximum tool rounds per turn',
      value => parsePositiveIntegerOption(value, '--max-tool-rounds'),
      50,
    )
    .action(async (goal: string, options, command) => {
      // Fail closed: a vanished turn (stall, killed child, nested parse) must
      // not inherit Commander's default exit 0.
      process.exitCode = 1;
      let runId: string | undefined;
      try {
        const cwd = await prepareGoalCliWorkspace(command);

        await applyRequestedPermissionMode(
          options,
          command,
          (mode, values) => `Unknown permission mode: ${mode}. Values: ${values}`,
        );

        const modelOverride: string | undefined = options.model ?? command?.optsWithGlobals?.()?.model;
        const resolved = resolveCommandProvider({ explicitModel: modelOverride });
        if (!resolved) {
          writeLoopLine(
            'Error: no provider configured. Set an API key, run `buddy onboard`, or set CODEBUDDY_PROVIDER=ollama.',
          );
          process.exit(1);
          return;
        }

        if (resolved.providerLabel === 'ollama') {
          const { fetchOllamaStatus } = await import('./ollama.js');
          const status = await fetchOllamaStatus(resolved.baseURL);
          if (!status.reachable) {
            const { DEFAULT_OLLAMA_MODEL } = await import('../providers/local-model-resolver.js');
            writeLoopLine(`Error: Ollama is not reachable. Start \`ollama serve\`, pull \`${DEFAULT_OLLAMA_MODEL}\`, then retry \`buddy loop\`.`);
            return;
          }
        }
        applyLocalLoopContextCap(resolved);

        if (options.judgeModel) process.env.CODEBUDDY_GOAL_JUDGE_MODEL = options.judgeModel;
        const judgeModel = resolveGoalCliJudgeModel(options.judgeModel);
        const maxToolRounds = resolveGoalCliMaxToolRounds(options.maxToolRounds, command);
        process.env.CODEBUDDY_DISABLE_MCP = process.env.CODEBUDDY_DISABLE_MCP ?? 'true';
        process.env.CODEBUDDY_HEADLESS = 'true';
        // Le budget de coût de la boucle pilote aussi le plafond global.
        if (options.budget !== undefined) process.env.MAX_COST = String(options.budget);

        const { CodeBuddyAgent } = await import('../agent/codebuddy-agent.js');
        const { ConfirmationService } = await import('../utils/confirmation-service.js');
        ConfirmationService.getInstance().setSessionFlag('allOperations', true);

        const memento = resolveMementoCliSettings(options);
        const createAgent = async () => {
          const created = new CodeBuddyAgent(
            resolved.apiKey,
            resolved.baseURL,
            resolved.model,
            maxToolRounds,
            false,
            undefined,
            cwd,
            undefined,
            resolveLocalGoalActorSystemPrompt(resolved, cwd),
          );
          await created.systemPromptReady;
          return created;
        };
        const agent = await createAgent();

        const { RunStore } = await import('../observability/run-store.js');
        const runStore = RunStore.getInstance();
        runId = runStore.startRun(goal, {
          channel: 'terminal',
          tags: ['loop', resolved.model || 'unknown'],
        });
        agent.setRunId(runId);

        const { runDevLoop, makeShellVerifier } = await import('../agent/dev-loop/dev-loop.js');
        // --verify-cmd swaps the LLM Verifier for a deterministic shell gate.
        const verify = options.verifyCmd ? makeShellVerifier(options.verifyCmd, { cwd }) : undefined;
        const noVerify = options.verify === false;
        const loopOptions = {
          ...(options.budget !== undefined ? { budgetUsd: options.budget } : {}),
          ...(judgeModel ? { judgeModel } : {}),
          ...(verify ? { verify } : {}),
          noVerify,
          noStructural: options.structural === false,
          noPlan: options.plan === false,
          allowTestEdits: options.allowTestEdits === true,
          ...(typeof options.testLockGlobs === 'string'
            ? {
                testLockGlobs: options.testLockGlobs
                  .split(',')
                  .map((part: string) => part.trim())
                  .filter(Boolean),
              }
            : {}),
          cwd,
          onMessage: (text: string) => writeLoopLine(`\n${text}`),
        };
        let result: DevLoopResult & { generations?: number };
        if (memento) {
          if (options.maxTurns !== undefined) {
            writeLoopLine(
              `--max-turns ignoré avec --memento : ${memento.maxGenerations} génération(s) × ${memento.turnsPerGeneration} tour(s).`,
            );
          }
          const { runMementoLoop } = await import('../agent/dev-loop/memento.js');
          // La génération 1 réutilise l'agent déjà créé ; les suivantes sont neuves.
          let firstAgent: typeof agent | null = agent;
          result = await runMementoLoop(
            async () => {
              const next = firstAgent ?? (await createAgent());
              firstAgent = null;
              if (runId) next.setRunId(runId);
              return next;
            },
            goal,
            { ...loopOptions, memento },
          );
        } else {
          result = await runDevLoop(agent, goal, {
            ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
            ...loopOptions,
          });
        }

        const ok = loopRunSucceeded(result, noVerify);
        writeLoopLine(
          `\nResult: ${result.status} — ${result.turnsUsed} turn(s), ` +
            `$${result.costUsd.toFixed(4)}, verification ${result.lastVerifierVerdict}` +
            (result.generations !== undefined ? `, ${result.generations} Memento generation(s).` : '.'),
        );
        if (result.inconsistentTests?.length) {
          writeLoopLine('Inconsistent test reports:');
          for (const flag of result.inconsistentTests) {
            writeLoopLine(`⚑ ${flag.file} :: ${flag.test} — ${flag.reason}`);
          }
        }
        writeLoopLine(`Log: buddy run show ${runId}`);
        const proof = process.env.CODEBUDDY_LESSON_OUTCOMES === 'true' && ok ? result.outcomeId : undefined;
        if (process.env.CODEBUDDY_LEARNING_FINALIZE === 'true') {
          await runStore.finalizeRun(runId, ok ? 'completed' : 'failed', undefined, proof);
        } else if (proof) {
          runStore.endRun(runId, 'completed', undefined, proof);
        } else {
          runStore.endRun(runId, ok ? 'completed' : 'failed');
        }
        // En Memento, chaque génération a déjà libéré son agent.
        if (!memento) await agent.dispose?.();
        process.exitCode = ok ? 0 : 1;
        process.exit(process.exitCode);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        writeLoopLine(`Loop error: ${message}`);
        if (runId) {
          try {
            const { getActiveRunStore } = await import('../observability/run-store.js');
            const journal = getActiveRunStore();
            if (process.env.CODEBUDDY_LEARNING_FINALIZE === 'true') await journal?.finalizeRun(runId, 'failed');
            else journal?.endRun(runId, 'failed');
          } catch {
            /* journal best-effort */
          }
        }
        process.exitCode = 1;
        process.exit(1);
      }
    });
}
