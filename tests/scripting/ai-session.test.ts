/** `ai.ask` of a script answers through an agent on the endpoint of the session. */
import { afterEach, expect, it, vi } from 'vitest';
import { setSessionLlmRoute } from '../../src/providers/session-llm-route.js';

const built: unknown[][] = [];
const dispose = vi.fn();
vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  // The script calls processUserMessage and owns the agent until session teardown.
  CodeBuddyAgent: class {
    dispose = dispose;
    constructor(...args: unknown[]) { built.push(args); }
    async processUserMessage(message: string) {
      return [{ type: 'user', content: message }, { type: 'assistant', content: `réponse à ${message}` }];
    }
  },
}));

afterEach(() => setSessionLlmRoute(null));

it('uses the key, the address and the model of the session, and returns its answer', async () => {
  setSessionLlmRoute({ apiKey: 'ollama', model: 'modele-local:8b', baseURL: 'http://127.0.0.1:9/v1' });
  const { createBuiltins } = await import('../../src/scripting/builtins.js');
  const builtins = createBuiltins({ workdir: process.cwd(), timeout: 1000, enableAI: true, enableBash: false, dryRun: false } as never, () => undefined);
  expect(await builtins.ai.ask('bonjour')).toBe('réponse à bonjour');
  expect(built).toEqual([['ollama', 'http://127.0.0.1:9/v1', 'modele-local:8b']]);
  expect(dispose).not.toHaveBeenCalled();
  setSessionLlmRoute(null);
  expect(dispose).toHaveBeenCalledExactlyOnceWith({ skipSessionLearning: true });
});
