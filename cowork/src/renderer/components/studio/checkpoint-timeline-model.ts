import type { TFunction } from 'i18next';

export interface CheckpointEntry {
  id: string;
  label: string;
  createdAt: number;
  files: string[];
}

export interface CheckpointDaySection {
  label: string;
  entries: CheckpointEntry[];
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function sectionLabel(timestamp: number, now: number, t: TFunction, locale?: string): string {
  const day = startOfLocalDay(timestamp);
  const today = startOfLocalDay(now);
  const yesterday = today - 24 * 60 * 60 * 1000;

  if (day === today) return t('studio.checkpointTimeline.today', 'Today');
  if (day === yesterday) return t('studio.checkpointTimeline.yesterday', 'Yesterday');
  return new Date(timestamp).toLocaleDateString(locale);
}

export function groupByDay(
  entries: readonly CheckpointEntry[],
  now: number,
  t: TFunction,
  locale?: string,
): CheckpointDaySection[] {
  const sections = new Map<string, CheckpointEntry[]>();

  for (const entry of [...entries].sort((a, b) => b.createdAt - a.createdAt)) {
    const label = sectionLabel(entry.createdAt, now, t, locale);
    const sectionEntries = sections.get(label) ?? [];
    sectionEntries.push(entry);
    sections.set(label, sectionEntries);
  }

  return [...sections.entries()].map(([label, sectionEntries]) => ({
    label,
    entries: sectionEntries,
  }));
}

export function summarize(entry: CheckpointEntry, t: TFunction): string {
  const n = entry.files.length;
  return n > 1
    ? t('studio.checkpointTimeline.fileOther', { n, defaultValue: '{{n}} files' })
    : t('studio.checkpointTimeline.fileOne', { n, defaultValue: '{{n}} file' });
}
