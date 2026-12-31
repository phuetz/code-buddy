import type { CoworkCrossChannelContinuity } from './cross-channel-continuity';
import { logError } from '../utils/logger';

/** What the shutdown needs from the companion thread shared with voice and Telegram. */
export type CompanionJournal = Pick<
  CoworkCrossChannelContinuity,
  'prepareToClose' | 'flushJournal' | 'flush' | 'resume'
>;

/** Once every turn is on disk, the rest is only comfort: journal order and mirrors. */
const SETTLE_MS = 5_000;
/** Without a copy, only the journal can save a turn, and another process may lock it for 30 s. */
const JOURNAL_MS = 35_000;

function within(operation: Promise<void>, limitMs: number): Promise<void> {
  return new Promise((resolve) => {
    const limit = setTimeout(resolve, limitMs);
    operation
      .catch((error) => logError('[App] Error flushing companion continuity:', error))
      .finally(() => { clearTimeout(limit); resolve(); });
  });
}

/**
 * Local turns first, messaging services second, each with its own limit. Call
 * `prepareToClose()` before anything else in the shutdown, and once more just before leaving.
 */
export async function closeCompanionJournal(journal: CompanionJournal): Promise<void> {
  if (journal.prepareToClose() > 0) await within(journal.flushJournal(), JOURNAL_MS);
  await within(journal.flush(), SETTLE_MS);
}
