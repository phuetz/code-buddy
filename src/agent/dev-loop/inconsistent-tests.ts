/**
 * Signalements « ce test me paraît faux ». Mémoire du processus + journal
 * JSONL append-only (O_APPEND), pas l'écrivain atomique des JSON d'état.
 * Le journal vit dans `.codebuddy/inconsistent-tests.jsonl` — pas hooks.json
 * ni settings.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../utils/logger.js';

export interface InconsistentTestFlag {
  file: string;
  test: string;
  reason: string;
  at: string;
}

const flags: InconsistentTestFlag[] = [];

export function resetInconsistentTestFlags(): void {
  flags.length = 0;
}

export function snapshotInconsistentTestFlags(): InconsistentTestFlag[] {
  return flags.map((flag) => ({ ...flag }));
}

export function formatInconsistentTestFlags(items: readonly InconsistentTestFlag[]): string {
  if (items.length === 0) return '';
  const lines = items.map((flag) => `- ${flag.file} :: ${flag.test} — ${flag.reason}`);
  return `Signalements de tests incohérents (flag_inconsistent_test) :\n${lines.join('\n')}`;
}

/** Ajoute le bloc courant s'il n'est pas déjà dans le texte. */
export function withInconsistentTestFlagBlock(text: string): string {
  const block = formatInconsistentTestFlags(flags);
  if (!block || text.includes('Signalements de tests incohérents')) return text;
  return text.trim() ? `${text}\n\n${block}` : block;
}

export function inconsistentTestJournalPath(cwd: string): string {
  return path.join(cwd, '.codebuddy', 'inconsistent-tests.jsonl');
}

export function recordInconsistentTestFlag(input: {
  file: string;
  test: string;
  reason: string;
  cwd: string;
}): { flag: InconsistentTestFlag; journaled: boolean; warning?: string } {
  const flag: InconsistentTestFlag = {
    file: input.file.trim(),
    test: input.test.trim(),
    reason: input.reason.trim(),
    at: new Date().toISOString(),
  };
  flags.push(flag);
  try {
    const file = inconsistentTestJournalPath(input.cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(
      file,
      fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY,
      0o600,
    );
    try {
      fs.writeSync(fd, `${JSON.stringify({ ...flag })}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return { flag, journaled: true };
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    logger.warn('flag_inconsistent_test: journal non écrit', { error: warning });
    return { flag, journaled: false, warning };
  }
}
