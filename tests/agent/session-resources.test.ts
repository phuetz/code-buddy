import { expect, it, vi } from 'vitest';
import { releaseSessionLlmRoute, runInSession, sessionOwner, setSessionLlmRoute } from '../../src/providers/session-llm-route.js';
import { createBuiltins } from '../../src/scripting/builtins.js';
import { getTreeOfThoughtReasoner } from '../../src/agent/reasoning/tree-of-thought.js';
import { getParallelSubagentRunner, getSubagentManager } from '../../src/agent/subagents.js';
import { _setActiveStrategy, _peekActiveStrategy } from '../../src/commands/handlers/agents-handler.js';
import { CodeBuddyMCPServer } from '../../src/mcp/mcp-server.js';

const route = { apiKey: 'fixture', baseURL: 'https://service.invalid/v1', model: 'spring' };
const disposed = vi.fn();
const created = vi.fn();
vi.mock('../../src/providers/auxiliary-llm.js', async importOriginal => ({
  ...await importOriginal<object>(), requireAuxiliaryEndpoint: () => route,
}));
vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    history: string[] = [];
    constructor() { created(sessionOwner()); }
    dispose() { disposed(this); }
    async processUserMessage(text: string) {
      this.history.push(text);
      return [{ type: 'assistant', content: this.history.join('/') }];
    }
  },
}));

it('isolates script history, detaches the nested agent and releases it with its owner', async () => {
  const a = {}, b = {};
  const { ai } = createBuiltins({ enableAI: true } as never, () => {});
  expect(await runInSession(a, () => ai.ask('one'))).toBe('one');
  expect(await runInSession(b, () => ai.ask('two'))).toBe('two');
  expect(await runInSession(a, () => ai.ask('three'))).toBe('one/three');
  expect(created.mock.calls).toEqual([[null], [null]]);
  releaseSessionLlmRoute(a);
  expect(disposed).toHaveBeenCalledTimes(1);
  expect(await runInSession(b, () => ai.ask('four'))).toBe('two/four');
  releaseSessionLlmRoute(b);
});

it.each([
  ['reasoning', () => getTreeOfThoughtReasoner(route.apiKey, route.baseURL, { model: route.model })],
  ['manager', () => getSubagentManager(route.apiKey, route.baseURL, route.model)],
  ['runner', () => getParallelSubagentRunner(route.apiKey, route.baseURL, 2, route.model)],
] as const)('scopes %s to a session and drops it on release', (_, get) => {
  const a = {}, b = {};
  const first = runInSession(a, get);
  const second = runInSession(b, get);
  expect(first === second).toBe(false);
  expect(runInSession(a, get)).toBe(first);
  releaseSessionLlmRoute(a);
  expect(runInSession(a, get) === first).toBe(false);
  expect(runInSession(b, get)).toBe(second);
  releaseSessionLlmRoute(a);
  releaseSessionLlmRoute(b);
});

it('keeps workflow state per owner', () => {
  const a = {}, b = {};
  runInSession(a, () => _setActiveStrategy('parallel'));
  expect(runInSession(b, _peekActiveStrategy)).toBe('hierarchical');
  releaseSessionLlmRoute(a);
  expect(runInSession(a, _peekActiveStrategy)).toBe('hierarchical');
});

it('renews a managed MCP agent when its endpoint changes', async () => {
  const server = Object.assign(Object.create(CodeBuddyMCPServer.prototype), { ensureWriteAccess: async () => {} });
  setSessionLlmRoute(route);
  const [first, concurrent] = await Promise.all([server.ensureAgent(), server.ensureAgent()]);
  expect(first).toBe(concurrent);
  route.model = 'winter';
  setSessionLlmRoute(route);
  expect(await server.ensureAgent()).not.toBe(first);
  expect(disposed).toHaveBeenCalledWith(first);
  setSessionLlmRoute(null);
});
