/**
 * EnhancedMemory.buildContext — query-aware recall (CODEBUDDY_MEMORY_QUERY_RECALL).
 * 10 memories, 2 relevant to the request but LESS important than the 8 others, so the
 * historical order puts them last. Hermetic: throwaway HOME, no embedding model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createIsolatedHome } from '../helpers/isolated-home.js';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));

import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';

const home = createIsolatedHome('enh-mem-query-');
let memory: EnhancedMemory | null = null;

beforeEach(() => {
  home.enter();
});

afterEach(async () => {
  try {
    memory?.dispose();
    await memory?.flush();
  } catch {
    /* ignore */
  }
  memory = null;
  home.leave();
});

async function seed(): Promise<EnhancedMemory> {
  const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
  memory = m;
  for (let i = 0; i < 8; i++) {
    await m.store({ type: 'fact', content: `note generique numero ${i} sur autre chose`, importance: 0.9 - i * 0.01 });
  }
  await m.store({ type: 'fact', content: 'le deploiement utilise kubernetes avec helm', importance: 0.52 });
  await m.store({ type: 'fact', content: 'helm charts versionnes dans le dossier deploy', importance: 0.5 });
  return m;
}

const lines = (ctx: string) => ctx.split('\n').filter((l) => l.startsWith('- ['));
const REQUEST = 'comment fonctionne le deploiement helm ?';

describe('buildContext — query recall', () => {
  it('PREUVE: recall({query}) seul filtre sur la phrase entière (aucune mémoire ne revient)', async () => {
    const m = await seed();
    const ctx = await m.buildContext({ query: REQUEST });
    expect(lines(ctx)).toHaveLength(0);
  });

  it('sans rankByQuery: ordre historique, pertinentes en dernier', async () => {
    const m = await seed();
    const l = lines(await m.buildContext({}));
    expect(l).toHaveLength(10);
    expect(l[8]).toMatch(/kubernetes|helm/);
    expect(l[9]).toMatch(/kubernetes|helm/);
  });

  it('avec rankByQuery: les 2 pertinentes en tête, 10 entrées au total', async () => {
    const m = await seed();
    const l = lines(await m.buildContext({ query: REQUEST, rankByQuery: true }));
    expect(l).toHaveLength(10);
    expect(l[0]).toMatch(/kubernetes|helm/);
    expect(l[1]).toMatch(/kubernetes|helm/);
    expect(l.slice(2).every((x) => x.includes('generique'))).toBe(true);
  });

  it('sans query, rankByQuery est sans effet (octet pour octet)', async () => {
    const m = await seed();
    const a = await m.buildContext({ includePreferences: true });
    const b = await m.buildContext({ includePreferences: true, rankByQuery: true });
    expect(b).toBe(a);
  });
});


describe('query recall regressions', () => {
  it('persists exactly one access for each returned memory and none for excluded memories', async () => {
    const m = await seed();
    for (let i = 0; i < 4; i++) {
      await m.store({ type: 'fact', content: `extra unrelated ${i}`, importance: 0.8 });
    }
    const read = async () => JSON.parse(await readFile(path.join(home.path, 'memory-index.json'), 'utf8'));
    const before = await read();
    const output = lines(await m.buildContext({ query: 'helm', rankByQuery: true }));
    const after = await read();
    expect(output).toHaveLength(10);
    for (const entry of after) {
      const old = before.find((item: { id: string }) => item.id === entry.id);
      const returned = output.includes(`- [${entry.type}] ${entry.content}`);
      expect(entry.accessCount).toBe(old.accessCount + (returned ? 1 : 0));
      if (!returned) expect(entry.lastAccessedAt).toBe(old.lastAccessedAt);
    }
  });

  it.each(['comment faire pour deployer helm', 'how would you do this for helm'])('ignores stop words: %s', async (query) => {
    const m = await seed();
    await m.store({ type: 'fact', content: 'pour faire une note tout a fait autre how would this for', importance: 0.6 });
    const output = lines(await m.buildContext({ query, rankByQuery: true }));
    expect(output[0]).toContain('helm');
  });

  it('classe le souvenir helm avant le véritable leurre you/do de la revue', async () => {
    const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
    memory = m;
    await m.store({ type: 'fact', content: 'helm charts versionnes dans le dossier deploy', importance: 0.55 });
    await m.store({ type: 'fact', content: 'you do this every morning in the kitchen', importance: 0.7 });
    const output = lines(await m.buildContext({ query: 'how would you do this for helm', rankByQuery: true }));
    expect(output).toEqual([
      '- [fact] helm charts versionnes dans le dossier deploy',
      '- [fact] you do this every morning in the kitchen',
    ]);
  });

  it.each(['you', 'do', 'you do'])('écarte le leurre anglais « %s » même avec dix concurrents', async (stopWords) => {
    const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
    memory = m;
    await m.store({ type: 'fact', content: 'helm charts versionnes dans le dossier deploy', importance: 0.55 });
    for (let i = 0; i < 11; i++) {
      await m.store({ type: 'fact', content: `${stopWords} this every morning in the kitchen ${i}`, importance: 0.7 });
    }
    const output = lines(await m.buildContext({ query: 'how would you do this for helm', rankByQuery: true }));
    expect(output).toHaveLength(10);
    expect(output[0]).toBe('- [fact] helm charts versionnes dans le dossier deploy');
  });

  it.each(['port', 'quel est le port d ecoute'])('does not promote support for %s', async (query) => {
    const m = await seed();
    await m.store({ type: 'fact', content: 'le support du schema', importance: 0.51 });
    const output = lines(await m.buildContext({ query, rankByQuery: true }));
    expect(output[0]).toContain('generique');
  });

  it.each([
    ['how would you do this in helm', 'you do this every morning in the kitchen'],
    ['where is helm', 'the oven is hot'],
    ['how to use helm', 'go to the kitchen'],
    ['what is the helm config in production', 'the backup is in the kitchen'],
    ['the chart of helm', 'a photo of the kitchen'],
    ['dis moi ou est helm', 'dis moi la verite'],
    ['DIS-MOI OÙ EST HELM ?', 'dis moi la vérité'],
    ['tell me about helm', 'tell me about the kitchen'],
    ['is it possible to use helm', 'it is on the kitchen table'],
    ["isn't helm available", "isn't the kitchen open"],
    ['does my helm work', 'my kitchen does smell'],
    ['tu peux me parler de helm', 'tu peux me voir dans la cuisine'],
    ['où puis-je trouver helm', 'je puis aller à la cuisine'],
    ['quel est ton avis sur helm', 'ton bol dans la cuisine'],
    ['comment faire pour deployer helm', 'pour faire une note tout a fait autre'],
    ['deployer helm dans le cluster', 'dans la cuisine'],
  ])('garde helm en tête devant onze leurres grammaticaux : %s', async (query, lure) => {
    const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
    memory = m;
    await m.store({ type: 'fact', content: 'helm charts versionnes dans le dossier deploy', importance: 0.55 });
    for (let i = 0; i < 11; i++) {
      await m.store({ type: 'fact', content: `${lure} ${i}`, importance: 0.7 });
    }
    const output = lines(await m.buildContext({ query, rankByQuery: true }));
    expect(output).toHaveLength(10);
    expect(output[0]).toBe('- [fact] helm charts versionnes dans le dossier deploy');
  });

  it.each(['go', 'ip', 'os', 'ci', 'cd', 'port'])('conserve le terme technique court %s', async (term) => {
    const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
    memory = m;
    await m.store({ type: 'fact', content: `${term} configuration`, importance: 0.55 });
    await m.store({ type: 'fact', content: 'the kitchen is open', importance: 0.9 });
    expect(lines(await m.buildContext({ query: `what is the ${term}`, rankByQuery: true }))[0])
      .toBe(`- [fact] ${term} configuration`);
  });

  it('sans terme informatif, conserve le classement par importance', async () => {
    const m = new EnhancedMemory({ useSQLite: false, embeddingEnabled: false, dataDir: home.path });
    memory = m;
    await m.store({ type: 'fact', content: 'is in to of dis moi', importance: 0.55 });
    await m.store({ type: 'fact', content: 'convention de nommage', importance: 0.9 });
    const output = lines(await m.buildContext({ query: 'is in to of dis moi', rankByQuery: true }));
    expect(output[0]).toBe('- [fact] convention de nommage');
  });

  it('admits lexical hits even with a full semantic tier', async () => {
    const m = await seed();
    // Deterministic semantic candidates: exercise the real selection and MMR
    // with controlled vectors, without downloading an embedding model.
    const internal = m as unknown as {
      config: { embeddingEnabled: boolean };
      memories: Map<string, { content: string; embedding: number[] }>;
      generateEmbedding: (query: string) => Promise<number[]>;
    };
    for (let i = 0; i < 4; i++) {
      await m.store({ type: 'fact', content: `semantic unrelated ${i}`, importance: 0.8 });
    }
    for (const entry of internal.memories.values()) {
      entry.embedding = entry.content.includes('helm') ? [0, 1] : [1, 0];
    }
    internal.config.embeddingEnabled = true;
    vi.spyOn(internal, 'generateEmbedding').mockResolvedValue([1, 0]);
    const output = lines(await m.buildContext({ query: REQUEST, rankByQuery: true }));
    expect(output).toHaveLength(10);
    expect(output[0]).toContain('helm');
    expect(output[1]).toContain('helm');
  });
});
