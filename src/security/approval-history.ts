/**
 * Historique des décisions d'approbation, lu dans le journal d'audit réel.
 *
 * Chaque porte de `ConfirmationService.requestConfirmation` écrit une entrée
 * `confirmation_granted` / `confirmation_denied` (source `gate:<provenance>`)
 * dans `<CODEBUDDY_AUDIT_DIR | ~/.codebuddy>/audit-AAAA-MM-JJ.jsonl`. Ce module
 * relit ces fichiers sans rien écrire : c'est la source de `buddy approvals`.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

export type ApprovalHistoryDecision = 'granted' | 'denied';

export interface ApprovalHistoryEntry {
  timestamp: string;
  decision: ApprovalHistoryDecision;
  /** Porte qui a tranché : `policy-engine`, `permission-mode`, `interactive-terminal`… */
  gate: string;
  /** Commande ou fichier visé. */
  target?: string;
  operation?: string;
  /** Vrai quand la décision vient d'une règle, faux quand elle vient d'un humain ou d'un réglage permissif. */
  deterministic?: boolean;
  feedback?: string;
  sessionId?: string;
}

export interface ApprovalHistoryResult {
  directory: string;
  files: string[];
  entries: ApprovalHistoryEntry[];
}

const AUDIT_FILE = /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/;

export function auditLogDirectory(): string {
  return process.env.CODEBUDDY_AUDIT_DIR || path.join(os.homedir(), '.codebuddy');
}

function parseLine(line: string): ApprovalHistoryEntry | null {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (!row || typeof row !== 'object') return null;
  const record = row as Record<string, unknown>;
  const decision = record.action === 'confirmation_granted'
    ? 'granted'
    : record.action === 'confirmation_denied'
      ? 'denied'
      : null;
  if (!decision || typeof record.timestamp !== 'string') return null;

  let details: Record<string, unknown> = {};
  if (typeof record.details === 'string') {
    try {
      const parsed: unknown = JSON.parse(record.details);
      if (parsed && typeof parsed === 'object') details = parsed as Record<string, unknown>;
    } catch {
      // Détails illisibles : l'entrée reste utile sans eux.
    }
  }
  const source = typeof record.source === 'string' ? record.source : '';
  return {
    timestamp: record.timestamp,
    decision,
    gate: typeof details.provenance === 'string' ? details.provenance : source.replace(/^gate:/, '') || 'unknown',
    ...(typeof record.target === 'string' ? { target: record.target } : {}),
    ...(typeof details.operation === 'string' ? { operation: details.operation } : {}),
    ...(typeof details.deterministic === 'boolean' ? { deterministic: details.deterministic } : {}),
    ...(typeof details.feedback === 'string' ? { feedback: details.feedback } : {}),
    ...(typeof record.sessionId === 'string' && record.sessionId ? { sessionId: record.sessionId } : {}),
  };
}

/**
 * Lit les décisions les plus récentes d'abord. Les fichiers sont parcourus du
 * plus récent au plus ancien et la lecture s'arrête dès que `limit` est atteint.
 */
export function readApprovalHistory(options: {
  directory?: string;
  limit?: number;
  decision?: ApprovalHistoryDecision;
} = {}): ApprovalHistoryResult {
  const directory = options.directory ?? auditLogDirectory();
  const limit = options.limit ?? 20;
  let names: string[] = [];
  try {
    names = fs.readdirSync(directory).filter((name) => AUDIT_FILE.test(name)).sort().reverse();
  } catch {
    return { directory, files: [], entries: [] };
  }

  const entries: ApprovalHistoryEntry[] = [];
  const files: string[] = [];
  for (const name of names) {
    const file = path.join(directory, name);
    files.push(file);
    let content: string;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    const fromFile: ApprovalHistoryEntry[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      const entry = parseLine(line);
      if (!entry) continue;
      if (options.decision && entry.decision !== options.decision) continue;
      fromFile.push(entry);
    }
    entries.push(...fromFile.reverse());
    if (entries.length >= limit) break;
  }
  return { directory, files, entries: entries.slice(0, limit) };
}

export function formatApprovalHistory(result: ApprovalHistoryResult): string {
  if (result.files.length === 0) {
    return `No audit log found in ${result.directory}. Approval decisions are recorded there by interactive and headless sessions.`;
  }
  if (result.entries.length === 0) {
    return `No approval decisions recorded in ${result.directory} (${result.files.length} audit file(s) read).`;
  }
  const lines = [`Approval decisions (${result.entries.length}, newest first) from ${result.directory}:`, ''];
  for (const entry of result.entries) {
    const icon = entry.decision === 'granted' ? '✓' : '✗';
    const by = entry.deterministic === false ? 'human/setting' : entry.deterministic === true ? 'rule' : 'unknown';
    lines.push(`  ${icon} ${entry.timestamp}  ${entry.decision.toUpperCase()} by ${entry.gate} (${by})`);
    if (entry.operation || entry.target) {
      lines.push(`    ${entry.operation ?? 'operation'}: ${entry.target ?? ''}`.trimEnd());
    }
    if (entry.feedback) lines.push(`    Reason: ${entry.feedback}`);
  }
  return lines.join('\n');
}
