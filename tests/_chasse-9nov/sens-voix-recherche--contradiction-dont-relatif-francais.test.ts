import { describe, it, expect } from 'vitest';
import { mkdtemp } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  detectMemoryContradiction,
  archiveContradictedMemories,
} from '../../src/sensory/dreaming.js';
import { removeTestDir } from '../helpers/tmp.js';

const older = {
  key: 'ragchat-stack',
  value: 'Le projet RagChat utilise Postgres et Qdrant',
  updatedAtMs: 1,
};
const newer = {
  key: 'ragchat-demo',
  value: 'Le projet RagChat, dont la démo est jeudi, utilise Postgres et Qdrant',
  updatedAtMs: 2,
};

describe('chasse 9/11 — le pronom relatif « dont » n est pas une négation', () => {
  it('témoin : une vraie négation française reste détectée', () => {
    const verdict = detectMemoryContradiction(older, {
      ...newer,
      value: 'Le projet RagChat n utilise plus Postgres et Qdrant',
    });
    expect(verdict.contradicted).toBe(true);
  });

  it('deux souvenirs compatibles, dont le plus récent contient « dont », ne se contredisent pas', () => {
    const verdict = detectMemoryContradiction(older, newer);
    expect(verdict.reason).toBe('');
    expect(verdict.contradicted).toBe(false);
  });

  it('le souvenir plus ancien n est pas archivé', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'chasse-dont-'));
    try {
      const result = await archiveContradictedMemories([older, newer], { cwd: tmp, now: Date.parse('2026-11-09T10:00:00Z') });
      expect(result.archived.map((a) => a.key)).toEqual([]);
      expect(result.kept.map((k) => k.key).sort()).toEqual(['ragchat-demo', 'ragchat-stack']);
    } finally {
      await removeTestDir(tmp);
    }
  });
});
