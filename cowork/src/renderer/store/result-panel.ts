/**
 * Result panel state, one entry per THREAD (plan Cowork 2.4, step E8).
 *
 * Fils = thread list + conversation + Result (Changes / Files / Preview / Journal). Everything the
 * panel remembers — open or folded, tab, what is previewed, what was already seen — is keyed by the
 * thread id, so a preview or an auto-open in thread A never leaks into thread B.
 *
 * Pure module (no React, no store): unit-tested in node and used by the store reducers.
 */

import type { ReportArtifactData, TableArtifactData } from '../utils/artifact-detector';

export const RESULT_TABS = ['changes', 'files', 'preview', 'journal'] as const;
export type ResultTab = (typeof RESULT_TABS)[number];

export function isResultTab(value: unknown): value is ResultTab {
  return typeof value === 'string' && (RESULT_TABS as readonly string[]).includes(value);
}

/** Artifact shown in the panel (same shape as the store's `activeArtifact`). */
export interface ArtifactPayload {
  id: string;
  kind: 'html' | 'svg' | 'mermaid' | 'react' | 'json' | 'report' | 'table';
  language: string;
  source: string;
  title?: string;
  report?: ReportArtifactData;
  table?: TableArtifactData;
}

export type ResultPreviewTarget = { kind: 'file'; path: string } | { kind: 'artifact'; artifact: ArtifactPayload } | { kind: 'app' };

export interface ResultPanelState {
  open: boolean;
  tab: ResultTab;
  /**
   * User turn during which the panel was closed by hand: production of that same turn does not
   * reopen it (a later productive turn may). `null` = never closed.
   */
  closedForTurn: number | null;
  /** Production already accounted for; auto-open fires only when it grows. `null` = thread not seen yet. */
  seenProduction: number | null;
  preview: ResultPreviewTarget | null;
}

export const DEFAULT_RESULT_PANEL: ResultPanelState = Object.freeze({
  open: false,
  tab: 'changes',
  closedForTurn: null,
  seenProduction: null,
  preview: null,
}) as ResultPanelState;

export function resultPanelOf(panels: Record<string, ResultPanelState>, sessionId: string): ResultPanelState {
  return panels[sessionId] ?? DEFAULT_RESULT_PANEL;
}

/** Copy of `panels` with `patch` merged into the thread's entry (created from the default if absent). */
export function patchResultPanels(
  panels: Record<string, ResultPanelState>,
  sessionId: string,
  patch: Partial<ResultPanelState>,
): Record<string, ResultPanelState> {
  return { ...panels, [sessionId]: { ...resultPanelOf(panels, sessionId), ...patch } };
}

/** Number of user turns of a thread: the identity of « this turn » for the manual-close rule. */
export function userTurnCount(messages: ReadonlyArray<{ role?: string }> | undefined): number {
  if (!messages) return 0;
  let count = 0;
  for (const message of messages) if (message.role === 'user') count += 1;
  return count;
}

/**
 * Old thread sections folded into the Result panel by E8: the legacy value (view or section) still
 * lands on Fils, with the matching tab open.
 */
export const LEGACY_RESULT_SECTIONS: Readonly<Record<'activity' | 'workspace', ResultTab>> = Object.freeze({
  activity: 'journal',
  workspace: 'files',
});
