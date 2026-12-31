import { isDeepStrictEqual } from 'node:util';
import { previewPrune, type PruneFilter, type PrunableSession } from '../../shared/session-prune';
import { isVoiceBackgroundMission, voiceMissionSessionId, type VoiceMissionLike } from '../../shared/voice-background-mission';

type Candidate = PrunableSession & { status?: string };
interface Sessions {
  listSessions(): Candidate[];
  getSession(id: string): Candidate | null;
  updateSessionSettings(id: string, updates: { archived: true }): boolean;
}

/** One pending preview in the main window. No archive targets come from the renderer. */
export function createSessionPruner(
  manager: () => Sessions | null | undefined,
  active: () => Promise<string | null>,
  isRemote: (id: string) => boolean = () => false,
  missions: () => VoiceMissionLike[] = () => [],
) {
  let revision = 0;
  let pending: Candidate[] | null = null;

  function protectedIds(current: string | null) {
    const ids = new Set([current]);
    for (const mission of missions()) {
      if (!isVoiceBackgroundMission(mission) || ['completed', 'failed', 'cancelled'].includes(mission.status)) continue;
      const id = voiceMissionSessionId(mission);
      if (id) ids.add(id);
    }
    return ids;
  }

  return {
    async preview(filter?: PruneFilter & { excludeId?: string }) {
      pending = null;
      const request = ++revision;
      if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
        return { revision: request, matches: [], ageSpan: null };
      }
      const current = await active();
      const sessions = manager();
      if (!sessions || request !== revision) throw new Error('Session preview unavailable');
      const protectedSessions = protectedIds(current);
      const candidates = sessions.listSessions().filter(s => s.id !== filter.excludeId &&
        !protectedSessions.has(s.id) && !isRemote(s.id) && s.status !== 'running');
      const result = previewPrune(candidates, filter, Date.now());
      pending = structuredClone(result.matches);
      const matches = pending.map(s => ({ id: s.id, title: s.title ?? '', updatedAt: s.updatedAt }));
      return { revision: request, matches, ageSpan: result.ageSpan };
    },
    async apply(expected: number) {
      const current = await active();
      const sessions = manager();
      if (!sessions || !pending || expected !== revision) throw new Error('Session preview unavailable');
      const matches = pending;
      pending = null;
      const protectedSessions = protectedIds(current);
      const archivedIds: string[] = [];
      for (const candidate of matches) {
        const { id } = candidate;
        try {
          const session = sessions.getSession(id);
          if (!session || protectedSessions.has(id) || isRemote(id) || session.status === 'running'
            || session.archived || session.pinned || !isDeepStrictEqual(session, candidate)) continue;
          if (sessions.updateSessionSettings(id, { archived: true })) archivedIds.push(id);
        } catch {
          // A failed row must not hide preceding successful writes.
          continue;
        }
      }
      return { ok: archivedIds.length === matches.length, archived: archivedIds.length, archivedIds };
    },
  };
}
