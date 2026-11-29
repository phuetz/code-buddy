import fs from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { GrillSession, type GrillClient, type GrillEvent } from './session.js';
import type { GrillLanguage } from './protocol.js';
import { approvedPlanFile } from './protocol.js';
import { redactGrillProse } from './redaction.js';

export interface GrillRunOptions {
  answers?: string;
  lang?: string;
  model?: string;
  apiKey?: string;
  baseURL?: string;
  cwd?: string;
}

export async function createGrillClient(options: Pick<GrillRunOptions, 'model' | 'apiKey' | 'baseURL'> = {}): Promise<GrillClient> {
  const { resolveCommandProvider } = await import('../commands/llm-provider-resolution.js');
  const provider = resolveCommandProvider({ explicitModel: options.model });
  if (!provider && !options.apiKey) throw new Error('Aucun fournisseur / No provider configured: buddy onboard');
  const { CodeBuddyClient } = await import('../codebuddy/client.js');
  return new CodeBuddyClient(options.apiKey || provider!.apiKey, options.model || provider?.model, options.baseURL || provider?.baseURL);
}

export function grillLanguage(value?: string): GrillLanguage {
  if (value !== undefined && value !== 'fr' && value !== 'en') throw new Error('--lang: fr | en');
  return value ?? 'fr';
}

/** JSON array is intentional: no blank-line ambiguity and no implicit approval at EOF. */
export async function runGrill(
  idea: string,
  options: GrillRunOptions,
  dependencies: {
    client?: GrillClient;
    output?: (value: string) => void;
    onEvent?: (event: GrillEvent) => void;
    readAnswer?: () => Promise<string>;
    input?: NodeJS.ReadStream;
  } = {},
): Promise<boolean> {
  const language = grillLanguage(options.lang);
  const answers = options.answers
    ? z.array(z.string().trim().min(1)).max(400).parse(JSON.parse(fs.readFileSync(options.answers, 'utf8')))
    : undefined;
  const sink = dependencies.output ?? (value => process.stdout.write(`${value}\n`));
  const output = (value: string) => sink(redactGrillProse(value));
  const session = new GrillSession(dependencies.client ?? await createGrillClient(options),
    idea, options.cwd ?? process.cwd(), language, dependencies.onEvent);
  let reader: ReturnType<typeof createInterface> | undefined;
  const input = dependencies.input ?? process.stdin;
  const interactive = !answers && (Boolean(dependencies.readAnswer) || Boolean(dependencies.input) || Boolean(input.isTTY));
  // Subscribe before the model starts: readline.question() discards lines typed while it is idle.
  if (interactive && !dependencies.readAnswer) reader = createInterface({ input, output: process.stdout });
  const lines = reader?.[Symbol.asyncIterator]();
  const attempt = async (action: () => Promise<string>): Promise<void> => {
    try { output(await action()); } catch (error) {
      if (!interactive) throw error;
      output(error instanceof Error ? error.message : String(error));
    }
  };
  try {
    await attempt(() => session.start());
    let index = 0;
    while (session.phase !== 'approved' && session.phase !== 'cancelled') {
      let answer: string;
      if (answers) {
        const next = answers[index++];
        if (next === undefined) {
          output(language === 'fr' ? 'Réponses épuisées : entretien en attente, aucun plan écrit.'
            : 'Answers exhausted: interview pending, no plan written.');
          return false;
        }
        answer = next;
      } else if (dependencies.readAnswer) {
        answer = await dependencies.readAnswer();
      } else if (lines) {
        process.stdout.write('> ');
        const next = await lines.next();
        if (next.done) { output('Fin de saisie / End of input. Aucun plan écrit / No plan written.'); return false; }
        answer = next.value;
      } else {
        output(language === 'fr' ? 'Entretien en attente : utilisez --answers reponses.json.'
          : 'Interview pending: use --answers answers.json.');
        return false;
      }
      if (answers && session.phase === 'approval' && index < answers.length
        && approvedPlanFile(answer)) {
        throw new Error('Réponses après accord final / Answers after final approval');
      }
      await attempt(() => session.respond(answer));
    }
    if (answers && index !== answers.length) throw new Error('Réponses inutilisées / Unused answers');
    return session.phase === 'approved';
  } finally { reader?.close(); }
}
