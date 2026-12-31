/**
 * conversation-history-model — ChatGPT-style history grouping: pinned first,
 * then date buckets (Aujourd'hui / Hier / 7 jours / 30 jours / Plus ancien),
 * archived excluded, folded search. Pure + deterministic (`now` injected).
 */
import type { Session } from '../types';

export type HistorySectionKey = 'pinned' | 'today' | 'yesterday' | 'week' | 'month' | 'older';

export interface HistorySection {
  /** Stable id of the bucket, translated by the UI (`threads.groups.<key>`, E8). */
  key: HistorySectionKey;
  /** Historical French label, kept for callers that still read it. */
  label: string;
  sessions: Session[];
}

const DAY = 24 * 60 * 60 * 1000;

function fold(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function groupSessions(
  sessions: ReadonlyArray<Session>,
  query: string,
  now: number,
): HistorySection[] {
  const needle = query.trim() ? fold(query.trim()) : null;
  const visible = sessions
    .filter((s) => !s.archived)
    .filter((s) => !needle || fold(s.title ?? '').includes(needle))
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const today = startOfToday.getTime();

  const buckets: Array<{ key: HistorySectionKey; label: string; test: (s: Session) => boolean }> = [
    { key: 'pinned', label: 'Épinglées', test: (s) => Boolean(s.pinned) },
    { key: 'today', label: "Aujourd'hui", test: (s) => s.updatedAt >= today },
    { key: 'yesterday', label: 'Hier', test: (s) => s.updatedAt >= today - DAY },
    { key: 'week', label: '7 derniers jours', test: (s) => s.updatedAt >= today - 7 * DAY },
    { key: 'month', label: '30 derniers jours', test: (s) => s.updatedAt >= today - 30 * DAY },
    { key: 'older', label: 'Plus ancien', test: () => true },
  ];

  const sections: HistorySection[] = buckets.map(({ key, label }) => ({ key, label, sessions: [] }));
  for (const session of visible) {
    for (let i = 0; i < buckets.length; i++) {
      if (buckets[i]!.test(session)) {
        sections[i]!.sessions.push(session);
        break;
      }
    }
  }
  return sections.filter((section) => section.sessions.length > 0);
}
