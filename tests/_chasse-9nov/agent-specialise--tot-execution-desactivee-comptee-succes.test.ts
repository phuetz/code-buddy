/**
 * Chasse aux bogues 2026-11-09 — zone agent-specialise.
 *
 * Défaut : sans exécuteur de commandes (cas de tous les appelants de
 * production via getTreeOfThoughtReasoner), executeCodeSafely renvoie
 * { success: true, output: '[Code execution disabled]' }. MCTS prend ce
 * succès pour une exécution réussie : +0.3 et état « completed », d'où un
 * arrêt anticipé « solution_found » sur un code qui lève une exception.
 *
 * Ce test affirme le comportement CORRECT : une exécution désactivée reste
 * neutre (pas de succès affirmé, pas de bonus, pas d'état « completed »).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const chat = vi.fn();

vi.mock('../../src/codebuddy/client.js', () => ({
  CodeBuddyClient: class {
    chat = chat;
  },
}));

function reply(content: string) {
  return { choices: [{ message: { content } }] };
}

describe('TreeOfThoughtReasoner — exécution de code désactivée', () => {
  afterEach(() => {
    chat.mockReset();
  });

  it('executeCodeSafely ne prétend pas avoir réussi quand aucun exécuteur n’est branché', async () => {
    const { TreeOfThoughtReasoner } = await import('../../src/agent/reasoning/tree-of-thought.js');
    const reasoner = new TreeOfThoughtReasoner('k', 'http://127.0.0.1:9', { model: 'm', mode: 'shallow' });

    const result = await (
      reasoner as unknown as {
        executeCodeSafely(code: string): Promise<{ success: boolean; output?: string }>;
      }
    ).executeCodeSafely('throw new Error("boom")');

    expect(result.success).not.toBe(true);
  });

  it('solve() ne donne ni bonus ni état « completed » à un code jamais exécuté', async () => {
    chat.mockImplementation(async (messages: Array<{ role: string; content: string }>) => {
      const system = messages[0]?.content ?? '';
      if (system.startsWith('You are an evaluator')) {
        return reply('0.65');
      }
      return reply('Approach 1:\nfunction solve() { throw new Error("x"); }');
    });

    const { TreeOfThoughtReasoner } = await import('../../src/agent/reasoning/tree-of-thought.js');
    const reasoner = new TreeOfThoughtReasoner('k', 'http://127.0.0.1:9', { model: 'm', mode: 'shallow' });

    const result = await reasoner.solve({ description: 'Write solve()' });

    const implementations = result.tree.children.filter(c => c.type === 'implementation');
    expect(implementations.length).toBeGreaterThan(0);

    for (const node of implementations) {
      // Le code n'a jamais tourné : pas d'état « completed »…
      expect.soft(node.state).not.toBe('completed');
      // … et pas de bonus d'exécution au-dessus de la note de l'évaluateur.
      expect.soft(node.score).toBeLessThanOrEqual(0.65 + 1e-9);
    }

    // L'arrêt anticipé ne doit venir que d'un vrai succès.
    expect.soft(result.solution?.score ?? 0).toBeLessThanOrEqual(0.9);
    expect.soft(result.stats.iterations).toBeGreaterThan(1);
  });
});
