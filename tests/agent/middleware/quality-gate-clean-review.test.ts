/**
 * Une revue déléguée propre ne doit pas devenir un constat.
 *
 * CodeGuardian renvoie `data: { issues: [], total: 0 }` et la sortie texte
 * « ✅ Aucun problème trouvé ». Le repli texte transformait cette phrase en
 * constat « FAILED », d'où un avertissement et un appel de modèle de plus à
 * chaque réponse finale (régression headless-artifact-completion,
 * session-memory : 5 requêtes au lieu de 4).
 */
import { describe, expect, it, vi } from 'vitest';
import type { MiddlewareContext } from '../../../src/agent/middleware/types.js';

const executeOn = vi.fn();

vi.mock('../../../src/agent/specialized/agent-registry.js', () => ({
  AgentRegistry: class {
    async registerBuiltInAgents(): Promise<void> {}
    executeOn = executeOn;
  },
}));

const { QualityGateMiddleware } = await import('../../../src/agent/middleware/quality-gate-middleware.js');

function finalAnswerContext(): MiddlewareContext {
  return {
    toolRound: 3,
    maxToolRounds: 6,
    sessionCost: 0,
    sessionCostLimit: 10,
    inputTokens: 0,
    outputTokens: 0,
    history: [{
      type: 'assistant',
      content: 'result.json contient la valeur demandée et la tâche est terminée sans autre fichier.',
      timestamp: new Date(),
    }],
    messages: [],
    isStreaming: false,
    changedFiles: ['result.json'],
  };
}

describe('portail qualité : revue déléguée propre', () => {
  it('laisse finir le tour quand CodeGuardian ne trouve aucun problème', async () => {
    executeOn.mockResolvedValue({
      success: true,
      data: { issues: [], total: 0 },
      output: '✅ Aucun problème trouvé',
    });
    const middleware = new QualityGateMiddleware();

    const result = await middleware.beforeFinish(finalAnswerContext());

    expect(executeOn).toHaveBeenCalledWith('code-guardian', expect.objectContaining({ action: 'find-issues' }));
    expect(result).toEqual({ action: 'continue' });
  });

  it('garde le repli texte pour un agent qui ne renvoie aucune liste structurée', async () => {
    executeOn.mockResolvedValue({ success: true, data: { report: 'texte' }, output: '- warning: variable inutilisée' });
    const middleware = new QualityGateMiddleware();

    const result = await middleware.beforeFinish(finalAnswerContext());

    expect(result.action).toBe('warn');
    expect(result.message).toContain('variable inutilisée');
  });
});
