import { mkdtempSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runEpisodeConsolidation, type EpisodeSummary } from '../../src/sensory/episodic-journal.js';
import { removeTestDir } from '../helpers/tmp.js';

describe('voie « entendu » : dates relatives et passage de minuit', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(path.join(os.tmpdir(), 'cb-episode-minuit-'));
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    vi.stubEnv('CODEBUDDY_SESSION_ID', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await removeTestDir(cwd);
  });

  it("ne réécrit pas le même énoncé entendu avec une date décalée d'un jour après minuit", async () => {
    // L'énoncé a été entendu le 9/11 à 21 h 55 ; rien de neuf n'est entendu ensuite.
    const heard = [{ text: "Demain j'ai rendez-vous chez le médecin", at: new Date(2026, 10, 9, 21, 55).getTime() }];
    const promoted: EpisodeSummary[] = [];
    const deps = {
      cwd,
      readConversation: async () => [],
      readHeard: async () => heard,
      promote: async (ep: EpisodeSummary) => {
        promoted.push(ep);
      },
    };

    const first = await runEpisodeConsolidation({ ...deps, now: new Date(2026, 10, 9, 22, 0).getTime() });
    expect(first?.line).toContain('Demain (2026-11-10)');

    const second = await runEpisodeConsolidation({ ...deps, now: new Date(2026, 10, 10, 0, 5).getTime() });

    const journal = readFileSync(path.join(cwd, '.codebuddy', 'companion', 'episodes.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as EpisodeSummary);
    // Attendu : la date reste celle de l'énoncé, aucun nouvel épisode n'est écrit ni promu.
    expect(promoted.map((ep) => ep.line)).toEqual([first?.line]);
    expect(journal).toHaveLength(1);
    expect(second).toBeNull();
  });
});
