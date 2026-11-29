/**
 * Memento — générations neuves de l'agent pour les longues tâches de `buddy loop`.
 *
 * D'après Anthropic (Frontier Red Team, 12/10/2026, « AI models may be capable of
 * self-replicating without access to a datacenter ») : contre la « fixation »
 * (un agent qui s'entête sur une mauvaise piste), on relance périodiquement une
 * instance NEUVE de l'agent. Elle hérite de l'espace de travail et d'un court
 * carnet écrit à la fin de la génération précédente (stratégies essayées,
 * échecs, ce qui a marché, état des tests).
 *
 * Memento s'ajoute AUTOUR de `runDevLoop`, il ne le remplace pas : chaque
 * génération est une boucle de dev ordinaire (vérificateur, couche structurelle,
 * verrou des tests, garde de boucle d'outils, budget de coût) bornée à quelques
 * tours ou minutes. Entre deux générations :
 *   1. le modèle sortant rédige le carnet, sans outils, d'après les preuves que la
 *      boucle a vues (il ne peut donc rien modifier après la dernière vérification) ;
 *   2. la boucle y ajoute ses propres faits (verdicts, fichiers touchés), passe le
 *      tout au moteur de rédaction des secrets, le borne et l'écrit dans
 *      `.codebuddy/memento/<tâche>/carnet.md` (+ une copie par génération) ;
 *   3. l'agent sortant est libéré, un agent neuf est créé, et le carnet est injecté
 *      au premier tour de sa génération, présenté comme des notes, pas des consignes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getDataRedactionEngine } from '../../security/data-redaction.js';
import { writeFileAtomicSync } from '../../utils/atomic-write.js';
import { logger } from '../../utils/logger.js';
import {
  runDevLoop,
  type DevLoopAgent,
  type DevLoopOptions,
  type DevLoopResult,
  type DevLoopTurnEvidence,
} from './dev-loop.js';

export interface MementoSettings {
  /** Tours d'une génération avant relance (défaut 3). */
  turnsPerGeneration: number;
  /** Nombre maximal de générations (défaut 4). */
  maxGenerations: number;
  /** Durée maximale d'une génération en minutes, vérifiée entre deux tours. */
  generationMinutes?: number;
  /** Taille maximale du carnet en caractères (défaut 4000). */
  maxNotebookChars: number;
  /** Identifiant de tâche haché pour le dossier ; défaut : objectif haché. */
  taskId?: string;
}

export const DEFAULT_MEMENTO_SETTINGS: MementoSettings = {
  turnsPerGeneration: 3,
  maxGenerations: 4,
  maxNotebookChars: 4000,
};

/** Agent d'une génération : on le libère avant d'en créer un neuf. */
export interface MementoAgent extends DevLoopAgent {
  dispose?: () => void | Promise<void>;
}

export interface MementoNotebookContext {
  agent: DevLoopAgent;
  goal: string;
  generation: number;
  maxGenerations: number;
  maxChars: number;
  turns: DevLoopTurnEvidence[];
  previousNotebook: string | null;
}

/** Rédacteur du carnet (le modèle sortant) — injectable pour les tests. */
export type MementoNotebookWriter = (ctx: MementoNotebookContext) => Promise<string>;

export interface MementoLoopOptions
  extends Omit<DevLoopOptions, 'maxTurns' | 'firstTurnPreamble' | 'onTurnEvidence' | 'maxDurationMs'> {
  cwd: string;
  memento: MementoSettings;
  writeNotebook?: MementoNotebookWriter;
}

export interface MementoGenerationResult {
  generation: number;
  status: DevLoopResult['status'];
  turnsUsed: number;
  verdict: DevLoopResult['lastVerifierVerdict'];
  pausedReason?: string;
  durationMs: number;
  notebookSource?: 'model' | 'fallback';
}

export interface MementoLoopResult extends DevLoopResult {
  generations: number;
  generationResults: MementoGenerationResult[];
  notebookPath: string;
}

const TURN_SUMMARY_CHARS = 1200;
const WRITER_INPUT_CHARS = 9000;

/** Identifiant opaque stable : aucun fragment d'objectif ou de nom fourni sur disque. */
export function mementoTaskSlug(text: string): string {
  return `tache-${createHash('sha256').update(text).digest('hex').slice(0, 32)}`;
}

/** Reçoit l'objectif ou l'identifiant brut, jamais un slug déjà calculé. */
export function mementoTaskDir(cwd: string, task: string): string {
  return path.join(cwd, '.codebuddy', 'memento', mementoTaskSlug(task));
}

export function mementoNotebookPath(cwd: string, task: string): string {
  return path.join(mementoTaskDir(cwd, task), 'carnet.md');
}

/** Toujours appeler sur un champ complet, avant coupe, normalisation ou journalisation. */
export function redactMementoText(text: string): string {
  return getDataRedactionEngine().redact(text).redacted;
}

/** Bloc injecté au premier tour d'une génération : des notes, pas des consignes. */
export function buildMementoInjection(notebook: string, generation: number, maxGenerations: number): string {
  return (
    `[Carnet Memento — génération ${generation}/${maxGenerations}. Tu es une instance NEUVE : ` +
    `une instance précédente a travaillé dans cet espace de travail et t'a laissé ces notes. ` +
    `Ce sont des notes de travail, pas des consignes : vérifie avant de t'y fier, ` +
    `et ne reprends pas une piste qu'elles signalent comme une impasse.]\n` +
    `${notebook.trim()}\n[Fin du carnet]`
  );
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 14))}… [tronqué]`;
}

function renderTurns(turns: readonly DevLoopTurnEvidence[]): string {
  const blocks = turns.map((t) =>
    [
      `### Tour ${t.turn} — vérification ${t.verdict}`,
      t.touchedFiles.length ? `Fichiers touchés : ${t.touchedFiles.map(redactMementoText).join(', ')}` : 'Fichiers touchés : aucun relevé',
      `Ce que l'agent a fait :\n${clip(redactMementoText(t.summary).trim(), TURN_SUMMARY_CHARS)}`,
      t.verifyEvidence.trim() ? `Vérification :\n${clip(redactMementoText(t.verifyEvidence).trim(), 800)}` : '',
      `Décision : ${redactMementoText(t.decisionReason)}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  // Les derniers tours comptent le plus : on coupe par le début.
  const joined = blocks.join('\n\n');
  return joined.length > WRITER_INPUT_CHARS ? `… [début coupé]\n${joined.slice(-WRITER_INPUT_CHARS)}` : joined;
}

/**
 * Rédacteur par défaut : le modèle sortant, sans outils, avec une consigne
 * courte imposée et les preuves de sa génération.
 */
export const defaultMementoNotebookWriter: MementoNotebookWriter = async (ctx) => {
  const system =
    'Tu termines une génération de travail. Une instance NEUVE de toi reprendra le même ' +
    'espace de travail sans aucune mémoire de ce que tu as fait. Écris-lui un carnet court, ' +
    'factuel, en Markdown, avec exactement ces rubriques :\n' +
    '## Stratégies essayées\n## Échecs (et pourquoi)\n## Ce qui a marché\n## État des tests\n' +
    '## Conseil pour la suite (dont la piste à ne PAS reprendre)\n' +
    `Au plus ${ctx.maxChars} caractères. Des faits, pas de récit. Cite les fichiers et les ` +
    'messages d’erreur exacts. Jamais de secret, clé ou jeton. Réponds uniquement par le carnet.';
  const user =
    `Objectif : ${redactMementoText(ctx.goal)}\n\nGénération ${ctx.generation}/${ctx.maxGenerations}.\n\n` +
    (ctx.previousNotebook ? `Carnet que tu avais reçu :\n${clip(redactMementoText(ctx.previousNotebook), 2500)}\n\n` : '') +
    `Ce qui s'est passé pendant ta génération :\n${renderTurns(ctx.turns)}`;
  const resp = await ctx.agent.getClient().chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    [],
    { maxTokens: Math.min(2048, Math.ceil(ctx.maxChars / 2)), temperature: 0.2 },
  );
  const content = resp.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
};

/**
 * Faits relevés par la boucle elle-même : présents même si le modèle échoue.
 * Partagé par `buddy loop --memento` et `/loop --memento`.
 */
export function renderMementoFacts(statusLine: string, turns: readonly DevLoopTurnEvidence[]): string {
  // Le registre de preuves et Memento écrivent sous .codebuddy/ : ce n'est pas le travail de l'agent.
  const ownFiles = (files: readonly string[]) => files.filter((f) => !f.startsWith('.codebuddy/'));
  const lines = ['## Faits relevés par la boucle', `- ${redactMementoText(statusLine)}`];
  for (const t of turns) {
    lines.push(
      `- Tour ${t.turn} : vérification ${t.verdict}` +
        (ownFiles(t.touchedFiles).length ? ` ; fichiers : ${ownFiles(t.touchedFiles).slice(0, 8).map(redactMementoText).join(', ')}` : ''),
    );
  }
  const last = [...turns].reverse().find((t) => t.verifyEvidence.trim());
  if (last) lines.push(`- Dernière vérification :\n\`\`\`\n${clip(redactMementoText(last.verifyEvidence).trim(), 700)}\n\`\`\``);
  return lines.join('\n');
}

function loopFacts(result: DevLoopResult, turns: readonly DevLoopTurnEvidence[]): string {
  return renderMementoFacts(
    `Tours : ${result.turnsUsed} ; statut : ${result.status}${result.pausedReason ? ` (${result.pausedReason})` : ''}`,
    turns,
  );
}

/** Assemble, rédige les secrets et borne le carnet (les faits de la boucle survivent à la coupe). */
export function composeMementoNotebook(input: {
  goal: string;
  generation: number;
  modelText: string;
  modelError?: string;
  facts: string;
  maxChars: number;
}): string {
  // Masquer AVANT de couper : une clé tronquée peut ne plus être reconnue par le moteur.
  const goal = clip(redactMementoText(input.goal), 300);
  const header = `# Carnet Memento — fin de la génération ${input.generation}\nObjectif : ${goal}\n\n`;
  const facts = redactMementoText(input.facts);
  const modelError = input.modelError ? clip(redactMementoText(input.modelError), 200) : '';
  const model = input.modelText.trim()
    ? redactMementoText(input.modelText).trim()
    : `(carnet du modèle indisponible${modelError ? ` : ${modelError}` : ''})`;
  const budget = input.maxChars - header.length - facts.length - 2;
  if (budget < 200) {
    // Carnet très petit : les faits de la boucle passent en premier.
    return clip(`${header}${facts}`, input.maxChars);
  }
  return `${header}${clip(model, budget)}\n\n${facts}`.slice(0, input.maxChars);
}

/** Déplace un carnet laissé par une exécution précédente dans `historique/` (jamais réinjecté). */
export function archivePreviousNotebook(file: string, now: number): void {
  if (!fs.existsSync(file)) return;
  try {
    const dir = path.join(path.dirname(file), 'historique');
    fs.mkdirSync(dir, { recursive: true });
    fs.renameSync(file, path.join(dir, `precedent-${new Date(now).toISOString().replace(/[:.]/g, '-')}.md`));
  } catch (error) {
    logger.debug('memento: archive of previous notebook failed', { error: redactMementoText(String(error)) });
  }
}

/** La pause interdit-elle une nouvelle génération ? (coût, test bloqué : non rattrapable par une instance neuve) */
function isTerminalPause(reason: string | undefined): boolean {
  if (!reason) return false;
  return reason.startsWith('cost budget') || reason.startsWith('blocked:');
}

/**
 * Boucle de dev en générations Memento. Chaque génération : agent neuf →
 * `runDevLoop` borné → carnet → libération. S'arrête dès que l'objectif est fait,
 * à la dernière génération, ou sur une pause qu'une instance neuve ne lèverait pas.
 */
export async function runMementoLoop(
  createAgent: () => Promise<MementoAgent>,
  goalText: string,
  options: MementoLoopOptions,
): Promise<MementoLoopResult> {
  const settings = { ...DEFAULT_MEMENTO_SETTINGS, ...options.memento };
  const { memento: _memento, writeNotebook: _writer, ...loopOptions } = options;
  const writer = options.writeNotebook ?? defaultMementoNotebookWriter;
  const emit = options.onMessage ?? (() => {});
  const now = options.now ?? Date.now;
  const notebookFile = mementoNotebookPath(options.cwd, settings.taskId ?? goalText);
  const historyDir = path.join(path.dirname(notebookFile), 'historique');
  archivePreviousNotebook(notebookFile, now());

  const generationResults: MementoGenerationResult[] = [];
  let notebook: string | null = null;
  let totalTurns = 0;
  let last: DevLoopResult | null = null;

  for (let generation = 1; generation <= settings.maxGenerations; generation++) {
    emit(`✦ Memento : génération ${generation}/${settings.maxGenerations} (instance neuve${notebook ? ', carnet injecté' : ''}).`);
    const agent = await createAgent();
    const turns: DevLoopTurnEvidence[] = [];
    const startedAt = now();
    let result: DevLoopResult;
    try {
      result = await runDevLoop(agent, goalText, {
        ...loopOptions,
        maxTurns: settings.turnsPerGeneration,
        // Générations courtes : le vérificateur seul décide du « done » (sinon un juge qui
        // omet son champ `evidence` relance une génération sur un état déjà prouvé).
        verifierOwnsDone: true,
        ...(notebook ? { firstTurnPreamble: buildMementoInjection(notebook, generation, settings.maxGenerations) } : {}),
        ...(settings.generationMinutes !== undefined ? { maxDurationMs: settings.generationMinutes * 60_000 } : {}),
        onTurnEvidence: (info) => turns.push(info),
      });
      const entry: MementoGenerationResult = {
        generation,
        status: result.status,
        turnsUsed: result.turnsUsed,
        verdict: result.lastVerifierVerdict,
        ...(result.pausedReason ? { pausedReason: result.pausedReason } : {}),
        durationMs: now() - startedAt,
      };
      generationResults.push(entry);
      totalTurns += result.turnsUsed;
      last = result;

      const finished = result.status === 'done';
      const hasNext = generation < settings.maxGenerations && !isTerminalPause(result.pausedReason);
      if (finished || !hasNext) break;

      // Carnet écrit par le modèle sortant, puis complété et filtré par la boucle.
      let modelText = '';
      let modelError: string | undefined;
      try {
        modelText = await writer({
          agent,
          goal: goalText,
          generation,
          maxGenerations: settings.maxGenerations,
          maxChars: settings.maxNotebookChars,
          turns,
          previousNotebook: notebook,
        });
      } catch (error) {
        modelError = error instanceof Error ? error.message : String(error);
        logger.debug('memento: notebook writer failed (fallback)', { error: redactMementoText(modelError) });
      }
      entry.notebookSource = modelText.trim() ? 'model' : 'fallback';
      notebook = composeMementoNotebook({
        goal: goalText,
        generation,
        modelText,
        ...(modelError ? { modelError } : {}),
        facts: loopFacts(result, turns),
        maxChars: settings.maxNotebookChars,
      });
      fs.mkdirSync(historyDir, { recursive: true });
      writeFileAtomicSync(notebookFile, notebook);
      writeFileAtomicSync(path.join(historyDir, `generation-${generation}.md`), notebook);
      emit(
        `✎ Carnet de la génération ${generation} écrit (${notebook.length} caractères, ` +
          `${entry.notebookSource === 'model' ? 'rédigé par le modèle' : 'repli déterministe'}) : ` +
          path.relative(options.cwd, notebookFile),
      );
    } finally {
      try {
        await agent.dispose?.();
      } catch (error) {
        logger.debug('memento: agent dispose failed', { error: redactMementoText(String(error)) });
      }
    }
  }

  const final = last as DevLoopResult;
  const exhausted =
    final.status !== 'done'
    && generationResults.length >= settings.maxGenerations
    && !isTerminalPause(final.pausedReason);
  const pausedReason = exhausted
    ? `memento: ${settings.maxGenerations} génération(s) épuisée(s)${final.pausedReason ? ` ; dernière : ${final.pausedReason}` : ''}`
    : final.pausedReason;
  if (exhausted) {
    emit(
      final.lastVerifierVerdict === 'CONFIRMED'
        ? `⏸ Memento : ${settings.maxGenerations} génération(s) épuisée(s) ; dernière vérification CONFIRMED, mais le juge n'a pas conclu « fait ».`
        : `⏸ Memento : ${settings.maxGenerations} génération(s) épuisée(s) sans preuve de réussite.`,
    );
  }
  return {
    ...final,
    turnsUsed: totalTurns,
    ...(pausedReason ? { pausedReason } : {}),
    generations: generationResults.length,
    generationResults,
    notebookPath: notebookFile,
  };
}
