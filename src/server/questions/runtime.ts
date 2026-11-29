import os from 'node:os';
import path from 'node:path';
import { QuestionHub } from './question-hub.js';

let hub: QuestionHub | undefined;
export function sharedQuestionsEnabled(): boolean {
  return process.env.CODEBUDDY_ALEXA_QUESTIONS === 'true';
}
export function getSharedQuestionHub(): QuestionHub {
  if (!sharedQuestionsEnabled()) throw new Error('Shared questions disabled');
  hub ??= new QuestionHub(process.env.CODEBUDDY_ALEXA_QUESTIONS_PATH
    ?? path.join(os.homedir(), '.local/share/lisa-entree-alexa/questions.json'));
  return hub;
}

export async function closeSharedQuestionHub(): Promise<void> {
  const current = hub;
  hub = undefined;
  await current?.close();
}

/** All displays get plain, short text; full operation stays on the existing audit surface. */
export function questionText(value: string, max = 300): string {
  return [...value.replace(/</g, '‹').replace(/>/g, '›').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('') || 'Question';
}
