/**
 * Memory Reviver — turns the skeleton CODEBUDDY_MEMORY.md and the per-agent
 * MEMORY.md files (full of "done" placeholders) into living, queryable memory.
 *
 * - Scans agent MEMORY.md files, drops empty "done" entries, keeps real ones.
 * - Promotes high-value facts into CODEBUDDY_MEMORY.md under the right section.
 * - Writes a compact memory_summary.md for system-prompt injection.
 * - Idempotent: safe to run after every session or on a cron tick.
 *
 * @module memory/memory-reviver
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';
import { readTextAtomicSync, writeFileAtomicSync } from '../utils/atomic-write.js';

const CODEBUDDY_DIR = '.codebuddy';
const GLOBAL_MEMORY = 'CODEBUDDY_MEMORY.md';
const AGENT_MEMORY_DIR = 'agent-memory';
const SUMMARY_FILE = 'memory_summary.md';
const MEMORY_SUBDIR = 'memory';

export interface ReviverOptions {
  workDir?: string;
  maxSummaryChars?: number;
  dropDonePlaceholders?: boolean;
}

const DEFAULTS = { maxSummaryChars: 1500, dropDonePlaceholders: true };

function globalMemoryPath(cwd: string) {
  return path.join(cwd, CODEBUDDY_DIR, GLOBAL_MEMORY);
}
function agentDir(cwd: string) {
  return path.join(cwd, CODEBUDDY_DIR, AGENT_MEMORY_DIR);
}
function summaryPath(cwd: string) {
  return path.join(cwd, CODEBUDDY_DIR, MEMORY_SUBDIR, SUMMARY_FILE);
}

/** True when an agent MEMORY.md entry is just an empty placeholder. */
export function isPlaceholderEntry(block: string): boolean {
  const body = block.replace(/^##[^\n]*(\n|$)/, '').trim();
  return body.length === 0 || /^done\s*$/i.test(body);
}

/**
 * Cut a file before each `## ` heading found outside a code fence. Joining the
 * pieces gives the input back; the first piece is the preamble.
 */
function splitBlocks(content: string): string[] {
  const blocks = [''];
  let fence: string | undefined;
  for (const line of content.split(/(?<=\n)/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence && /^##[ \t]/.test(line)) blocks.push('');
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
    }
    blocks[blocks.length - 1] += line;
  }
  return blocks;
}

/** Bytes as a latin1 string: every byte survives a round trip. `null` when the file cannot be read. */
function readBytes(file: string): string | null {
  try {
    return fs.readFileSync(file).toString('latin1');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    logger.warn(`Memory file left untouched, it cannot be read: ${file}`, { error: String(error) });
    return null;
  }
}

/**
 * Read an agent MEMORY.md and return only the non-placeholder entries,
 * grouped by date heading.
 */
export function extractRealEntries(content: string): Array<{ date: string; text: string }> {
  const out: Array<{ date: string; text: string }> = [];
  for (const part of splitBlocks(content).slice(1)) {
    const m = part.match(/^##[ \t]+([^\r\n]+)\r?\n([\s\S]*)$/);
    if (!m) continue;
    const date = m[1]?.trim();
    const rawText = m[2];
    if (date === undefined || rawText === undefined) continue;
    const text = rawText.trim();
    if (!text || /^done\s*$/i.test(text)) continue;
    out.push({ date, text });
  }
  return out;
}

export interface ReviveResult {
  agentsScanned: number;
  realEntriesFound: number;
  promoted: number;
  placeholdersDropped: number;
  summaryWritten: boolean;
}

/**
 * Revive memory: clean agent files, promote facts, write a summary.
 * Idempotent across runs.
 */
export function reviveMemory(options: ReviverOptions = {}): ReviveResult {
  const cwd = options.workDir ?? process.cwd();
  const drop = options.dropDonePlaceholders ?? DEFAULTS.dropDonePlaceholders;
  const maxSummary = options.maxSummaryChars ?? DEFAULTS.maxSummaryChars;

  const result: ReviveResult = {
    agentsScanned: 0,
    realEntriesFound: 0,
    promoted: 0,
    placeholdersDropped: 0,
    summaryWritten: false,
  };

  const aDir = agentDir(cwd);
  const allReal: Array<{ date: string; text: string; agent: string }> = [];

  if (fs.existsSync(aDir)) {
    for (const entry of fs.readdirSync(aDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const memFile = path.join(aDir, entry.name, 'MEMORY.md');
      if (!fs.existsSync(memFile)) continue;
      const bytes = readBytes(memFile);
      if (bytes === null) continue;
      result.agentsScanned++;
      const real = extractRealEntries(Buffer.from(bytes, 'latin1').toString('utf8'));
      result.realEntriesFound += real.length;
      for (const r of real) allReal.push({ ...r, agent: entry.name });

      if (drop) {
        const [preamble = '', ...blocks] = splitBlocks(bytes);
        const kept = blocks.filter((block) => !isPlaceholderEntry(block));
        if (kept.length < blocks.length) {
          result.placeholdersDropped += blocks.length - kept.length;
          writeFileAtomicSync(memFile, Buffer.from(preamble + kept.join(''), 'latin1'), { mode: 0o600 });
        }
      }
    }
  }

  // Promote into global CODEBUDDY_MEMORY.md under ## Custom
  const gPath = globalMemoryPath(cwd);
  // An unreadable global file is left alone: nothing is promoted this time.
  const readable = readBytes(gPath) !== null;
  let global = readable ? readTextAtomicSync(gPath, '') : '';
  const customHeading = /^## Custom[^\S\r\n]*(\r?\n|$)/m;
  if (!customHeading.test(global)) {
    global += '\n## Custom\n';
  }
  // Les entrees sont ECRITES sous la forme « - [agent · date] texte », les
  // lignes suivantes prefixees de `  |` : le format de continuation que
  // PersistentMemoryManager relit. Sans ce prefixe, le fichier devenait
  // illisible a la session suivante. Une entree se compare en entier, avec ou
  // sans la cle que ce gestionnaire ajoute en reecrivant le fichier.
  const cle = (texte: string): string =>
    texte.split(/\r?\n/).map((ligne) => ligne.trim()).join('\n').trim().toLowerCase();
  const existing: string[] = [];
  let inEntry = false;
  for (const ligne of global.split(/\r?\n/)) {
    if (/^-\s/.test(ligne)) {
      existing.push(ligne.replace(/^-\s*(?:\*\*[^*]*\*\*:\s*)?(?:\[[^\]]*? · (?:[^[\]]|\[[^\]]*\])*\]\s*)?/, ''));
      inEntry = true;
    } else if (inEntry && ligne.startsWith('  |')) {
      existing[existing.length - 1] += `\n${ligne.slice(3)}`;
    } else {
      inEntry = false;
    }
  }
  const existingCustom = new Set(existing.map(cle).filter(Boolean));
  const toPromote = allReal.filter((r) => !existingCustom.has(cle(r.text)));
  if (readable && toPromote.length > 0) {
    const block = toPromote
      .map((r) => `- [${r.agent} · ${r.date.replace(/\[/g, '(').replace(/\]/g, ')')}] ${r.text.replace(/\r?\n/g, '\n  |')}`)
      .join('\n');
    // A function, so that `$` in a remembered text stays itself.
    global = global.replace(customHeading, (heading) => `${heading}${heading.endsWith('\n') ? '' : '\n'}${block}\n`);
    writeFileAtomicSync(gPath, global, { mode: 0o600 });
    result.promoted = toPromote.length;
  }

  // Write compact summary for prompt injection
  const memDir = path.join(cwd, CODEBUDDY_DIR, MEMORY_SUBDIR);
  if (!fs.existsSync(memDir)) fs.mkdirSync(memDir, { recursive: true });
  const facts = allReal.slice(-12).map((r) => `- ${r.text}`);
  const summary = ['# Memory Summary', '', 'Living memory (revived):', ...facts, ''].join('\n');
  const text = summary.substring(0, maxSummary);
  const current = readBytes(summaryPath(cwd));
  if (current !== null && current !== Buffer.from(text, 'utf8').toString('latin1')) {
    writeFileAtomicSync(summaryPath(cwd), text, { mode: 0o600 });
  }
  result.summaryWritten = current !== null;

  logger.info('Memory revived', { ...result });
  return result;
}

export function loadRevivedSummary(workDir: string = process.cwd()): string | null {
  const p = summaryPath(workDir);
  const c = readTextAtomicSync(p, '');
  return c || null;
}
