import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { resolveTryProvider, runTryDemo, type TryProvider } from '../../src/commands/try.js';

// Chasse 9/11, zone commandes-m-z : `buddy try --model X` sur la voie ChatGPT OAuth.
// Les voies --use-api-key, Ollama et --base-url honorent `modelOverride` ; la voie
// ChatGPT renvoie le modèle par défaut du catalogue. Comportement correct attendu :
// le modèle demandé est utilisé, ou la démo refuse (aucun fournisseur).
describe('buddy try --model sur la voie ChatGPT OAuth', () => {
  it('utilise le modèle demandé ou refuse, jamais le modèle par défaut en silence', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const provider = await resolveTryProvider({
      env: {},
      hasChatGptCredentials: () => true,
      modelOverride: 'gpt-5.4-mini',
      fetchImpl,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    if (provider !== null) {
      expect(provider.kind).toBe('chatgpt');
      expect(provider.model).toBe('gpt-5.4-mini');
    }
  });

  it("n'annonce pas un succès obtenu avec un autre modèle que celui demandé", async () => {
    const agentModels: string[] = [];
    const stdout: string[] = [];
    const code = await runTryDemo({
      verbose: true,
      env: {},
      hasChatGptCredentials: () => true,
      modelOverride: 'gpt-5.4-mini',
      fetchImpl: vi.fn<typeof fetch>(),
      // Un espace fourni par l'appelant est conservé : aucune écriture, aucun nettoyage.
      createWorkspace: async () => join(tmpdir(), 'cb-chasse-9nov-try-non-cree'),
      createAgent: async (provider: TryProvider) => {
        agentModels.push(provider.model);
        return { systemPromptReady: Promise.resolve(), processUserMessage: async () => [] };
      },
      verify: async () => ({ success: true, output: 'pass 2' }),
      stdout: (message) => stdout.push(message),
      stderr: () => {},
    });

    if (code === 0) {
      // La démo a tourné et réussi : elle doit l'avoir fait avec le modèle demandé.
      expect(agentModels).toEqual(['gpt-5.4-mini']);
    } else {
      // Refus explicite : aucun agent n'a été lancé.
      expect(agentModels).toEqual([]);
    }
  });
});
