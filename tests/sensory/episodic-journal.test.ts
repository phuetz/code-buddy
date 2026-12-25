/**
 * Phase 6 of the interactions refonte: the episodic journal — consolidate the heard DIALOGUE into a
 * short "what we talked about" line (distinct from dreaming's sensor stats) and promote it to memory.
 * Pure core + a best-effort pass, all seams injected (no real percept store / memory / home dir).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  summarizeConversationEpisode,
  summarizeEpisode,
  runEpisodeConsolidation,
  promoteEpisode,
  type EpisodeSummary,
} from '../../src/sensory/episodic-journal.js';
import { listLessonProposals } from '../../src/sensory/dreaming.js';
import { getMemoryManager, resetMemoryManagerForTests } from '../../src/memory/persistent-memory.js';
import { recordCompanionPercept } from '../../src/companion/percepts.js';
import { logger } from '../../src/utils/logger.js';

describe('summarizeEpisode', () => {
  it('keeps the last few distinct utterances and drops consecutive duplicates', () => {
    const ep = summarizeEpisode(
      ['bonjour', 'bonjour', 'on regarde le bug du train', 'et les tests', 'et les tests', ''],
      1000,
    );
    expect(ep.count).toBe(5); // empties dropped
    expect(ep.topics).toEqual(['bonjour', 'on regarde le bug du train', 'et les tests']);
    expect(ep.line).toContain('on regarde le bug du train');
    expect(ep.at).toBe(1000);
  });

  it('caps to the last 6 topics', () => {
    const ep = summarizeEpisode(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 0);
    expect(ep.topics).toEqual(['c', 'd', 'e', 'f', 'g', 'h']);
  });

  it('produces no line when there is nothing', () => {
    expect(summarizeEpisode([], 0).line).toBe('');
    expect(summarizeEpisode(['  ', ''], 0).line).toBe('');
  });
});

describe('summarizeConversationEpisode', () => {
  it('keeps where both people were, corrections, commitments and open loops', () => {
    const episode = summarizeConversationEpisode(
      [
        { role: 'user', content: 'Je veux construire un avatar MetaHuman pour Lisa.' },
        {
          role: 'assistant',
          content: 'Je vais définir le protocole entre Code Buddy et Unreal Engine.',
        },
        { role: 'user', content: 'Non, garde Code Buddy comme cerveau principal.' },
        {
          role: 'assistant',
          content: 'Compris, Code Buddy restera le cerveau. On reparle plus tard du rendu final.',
        },
      ],
      1_000
    );

    expect(episode.topics).toEqual(expect.arrayContaining(['code', 'buddy', 'cerveau']));
    expect(episode.corrections?.at(-1)).toContain('cerveau principal');
    expect(episode.commitments?.at(-1)).toContain('protocole');
    expect(episode.openLoops?.at(-1)).toContain('plus tard');
    expect(episode.line).toContain('Dernière position de Lisa');
  });
});

describe('runEpisodeConsolidation', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'episode-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('consolidates heard dialogue and promotes the episode', async () => {
    const promoted: EpisodeSummary[] = [];
    const ep = await runEpisodeConsolidation({
      cwd: tmp,
      now: 42,
      readHeard: async () => ['le déploiement de ce matin', 'et la revue de code'],
      promote: async (e) => void promoted.push(e),
    });
    expect(ep).not.toBeNull();
    expect(ep!.line).toContain('déploiement');
    expect(promoted).toHaveLength(1);
    expect(promoted[0]!.line).toBe(ep!.line);
  });

  it('returns null when nothing was heard', async () => {
    const promoted: EpisodeSummary[] = [];
    const ep = await runEpisodeConsolidation({
      cwd: tmp,
      readHeard: async () => [],
      promote: async (e) => void promoted.push(e),
    });
    expect(ep).toBeNull();
    expect(promoted).toHaveLength(0);
  });

  it('lets an LLM refine the episode line when the wording stays grounded', async () => {
    const ep = await runEpisodeConsolidation({
      cwd: tmp,
      readHeard: async () => ['des trucs', 'et des machins'],
      refine: async () => 'On a surtout parlé de trucs et de machins.',
      promote: async () => {},
    });
    expect(ep!.line).toBe('On a surtout parlé de trucs et de machins.');
  });

  it('reports the template fallback when LLM refinement fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const ep = await runEpisodeConsolidation({
        cwd: tmp,
        readHeard: async () => ['du déploiement'],
        refine: async () => {
          throw new Error('refiner offline');
        },
        promote: async () => {},
      });

      expect(ep?.line).toContain('du déploiement');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[episode] refinement failed; keeping template: refiner offline'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the never-throws contract when the dialogue reader fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(
        runEpisodeConsolidation({
          cwd: tmp,
          readHeard: async () => {
            throw new Error('percept store unavailable');
          },
          promote: async () => {},
        }),
      ).resolves.toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[episode] could not read recent dialogue: percept store unavailable'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the never-throws contract when an injected promotion fails', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await expect(
        runEpisodeConsolidation({
          cwd: tmp,
          readHeard: async () => ['un épisode à garder'],
          promote: async () => {
            throw new Error('memory offline');
          },
        }),
      ).resolves.toMatchObject({ topics: ['un épisode à garder'] });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[episode] could not promote episode: memory offline'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('consolidates a complete cross-channel exchange and deduplicates an unchanged episode', async () => {
    const promoted: EpisodeSummary[] = [];
    const readConversation = async () => [
      { role: 'user' as const, content: 'Continuons le projet MetaHuman.' },
      { role: 'assistant' as const, content: 'Je vais préparer le protocole Unreal.' },
    ];
    const options = {
      cwd: tmp,
      readConversation,
      promote: async (episode: EpisodeSummary) => void promoted.push(episode),
    };

    const first = await runEpisodeConsolidation(options);
    const unchanged = await runEpisodeConsolidation(options);

    expect(first?.lastUserPoint).toContain('MetaHuman');
    expect(first?.lastAssistantPosition).toContain('Unreal');
    expect(unchanged).toBeNull();
    expect(promoted).toHaveLength(1);
  });

  it('never throws and does not promote when the utterances are all empty', async () => {
    const promoted: EpisodeSummary[] = [];
    const ep = await runEpisodeConsolidation({
      cwd: tmp,
      readHeard: async () => ['   ', ''],
      promote: async (e) => void promoted.push(e),
    });
    expect(ep).toBeNull();
    expect(promoted).toHaveLength(0);
  });

  it('does not turn ambient television into a conversation episode', async () => {
    for (const [text, responded, decisionReason] of [
      ['Bienvenue dans cette émission', false, 'ambient'],
      ['Buddy, résume mon travail', true, 'addressed'],
      ['Pour vous qui nous regardez', false, 'ambient-in-window'],
      ['Oui, continue', true, 'engaged'],
    ] as const) {
      await recordCompanionPercept(
        {
          modality: 'hearing',
          source: 'test',
          summary: `Heard: ${text}`,
          payload: { text, responded, decisionReason },
        },
        { cwd: tmp }
      );
    }

    const promoted: EpisodeSummary[] = [];
    const episode = await runEpisodeConsolidation({
      cwd: tmp,
      promote: async (value) => void promoted.push(value),
    });

    expect(episode?.topics).toEqual(['Buddy, résume mon travail', 'Oui, continue']);
    expect(episode?.line).not.toContain('émission');
    expect(promoted).toHaveLength(1);
  });

  it('fails closed instead of growing the journal when rotation cannot complete', async () => {
    const dir = join(tmp, '.codebuddy', 'companion');
    const journal = join(dir, 'episodes.jsonl');
    const oversized = 'x'.repeat(512 * 1024 + 1);
    mkdirSync(dir, { recursive: true });
    writeFileSync(journal, oversized, 'utf8');
    mkdirSync(`${journal}.1`); // rename(file, directory) fails deterministically
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    try {
      await runEpisodeConsolidation({
        cwd: tmp,
        readHeard: async () => ['un nouvel épisode'],
        promote: async () => {},
      });

      expect(statSync(journal).size).toBe(Buffer.byteLength(oversized));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('[episode] could not persist episode:'));
    } finally {
      warn.mockRestore();
    }
  });

  it('convertit les dates relatives en dates absolues dans summarizeEpisode et summarizeConversationEpisode quand CODEBUDDY_DREAM_CURATION=true', () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    try {
      const now = Date.parse('2026-11-02T09:00:00Z');
      const ep = summarizeEpisode(["J'ai un train demain matin", 'We deploy next week'].map(text => ({ text, at: now })), now);
      expect(ep.line).toContain('2026-11-03');
      expect(ep.line).toContain('2026-11-09');

      const convEp = summarizeConversationEpisode(
        [
          {
            role: 'user',
            content: 'Le serveur a planté hier soir.',
            timestamp: '2026-10-15T10:00:00.000Z',
          } as { role: 'user'; content: string; timestamp: string },
          { role: 'assistant', content: 'Je vais corriger le module demain.' },
        ],
        now,
      );
      expect(convEp.line).toContain('2026-10-14'); // ancré sur le timestamp ISO du tour (15 oct -> hier = 14 oct)
      expect(convEp.line).toContain('2026-11-03'); // repli sur now (2 nov -> demain = 3 nov)
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('ne laisse plus promoteEpisode écraser episode:recent sans garder l ancien quand CODEBUDDY_DREAM_CURATION=true, et reste identique quand OFF', async () => {
    resetMemoryManagerForTests();
    const manager = getMemoryManager({
      projectMemoryPath: join(tmp, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      userMemoryPath: join(tmp, 'user-memory.md'),
    });
    await manager.initialize();

    // 1) Quand OFF (par défaut) : comportement historique (remplacement direct)
    delete process.env.CODEBUDDY_DREAM_CURATION;
    await promoteEpisode({ at: 100, count: 1, topics: ['sujet A'], line: 'Récemment, on a parlé de : sujet A.' });
    await promoteEpisode({ at: 200, count: 1, topics: ['sujet B'], line: 'Récemment, on a parlé de : sujet B.' });
    expect(manager.recall('episode:recent', 'project')).toBe('Récemment, on a parlé de : sujet B.');

    // 2) Quand ON (CODEBUDDY_DREAM_CURATION=true) : garde l'ancien épisode avec le nouveau
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    try {
      await promoteEpisode({ at: 300, count: 1, topics: ['sujet C'], line: 'Récemment, on a parlé de : sujet C.' });
      const recalled = manager.recall('episode:recent', 'project') ?? '';
      expect(recalled).toContain('Récemment, on a parlé de : sujet B.');
      expect(recalled).toContain('Récemment, on a parlé de : sujet C.');
    } finally {
      vi.unstubAllEnvs();
      resetMemoryManagerForTests();
    }
  });

  it('dépose une proposition de leçon en attente quand une correction de dialogue revient 3 fois sur 2 sessions distinctes', async () => {
    vi.stubEnv('CODEBUDDY_DREAM_CURATION', 'true');
    try {
      const episodes = [
        { sessionId: 'ep-sess-1', at: 1_000, context: 'le module audio' },
        { sessionId: 'ep-sess-1', at: 2_000, context: 'le serveur websocket' },
        { sessionId: 'ep-sess-2', at: 3_000, context: 'le pont bluetooth' },
      ];
      for (const item of episodes) {
        await runEpisodeConsolidation({
          cwd: tmp,
          now: item.at,
          sessionId: item.sessionId,
          readConversation: async () => [
            { role: 'user', content: `On avance sur ${item.context}` },
            { role: 'assistant', content: `Je lance la commande globale pour ${item.context}.` },
            { role: 'user', content: "Non, n'utilise jamais pkill global sur cette machine." },
          ],
          promote: async () => {},
        });
      }

      const proposals = await listLessonProposals({ cwd: tmp, status: 'pending' });
      expect(proposals).toHaveLength(1);
      expect(proposals[0]!.occurrences).toBe(3);
      expect(proposals[0]!.sessionIds).toEqual(['ep-sess-1', 'ep-sess-2']);
      expect(proposals[0]!.lesson).toContain('pkill global');

      // Forme serveur (src/server/index.ts:2082) : SANS sessionId injecté
      const tmpServer = mkdtempSync(join(tmpdir(), 'episode-server-'));
      try {
        const contexts = ['le module audio', 'le serveur websocket', 'le pont bluetooth'];
        for (let i = 0; i < contexts.length; i++) {
          const ep = await runEpisodeConsolidation({
            cwd: tmpServer,
            now: 40_000 + i * 1_000,
            readConversation: async () => [
              { role: 'user', content: `On avance sur ${contexts[i]}` },
              { role: 'assistant', content: `Je lance la commande globale pour ${contexts[i]}.` },
              { role: 'user', content: "Non, n'utilise jamais pkill global sur cette machine." },
            ],
            promote: async () => {},
          });
          expect(ep?.sessionId).toBeTruthy();
        }
        const serverProposals = await listLessonProposals({ cwd: tmpServer, status: 'pending' });
        expect(serverProposals).toHaveLength(1);
        expect(serverProposals[0]!.occurrences).toBe(3);
        expect(serverProposals[0]!.sessionIds).toHaveLength(3);
        expect(serverProposals[0]!.lesson).toContain('pkill global');
      } finally {
        rmSync(tmpServer, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
