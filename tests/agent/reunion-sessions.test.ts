import { afterEach, expect, it, vi } from 'vitest';
import { getMultiAgentSystem, resetMultiAgentSystem } from '../../src/agent/multi-agent/multi-agent-system.js';
import { getSessionLlmRoute, publishSessionLlmRoute, runDetached, runInSession } from '../../src/providers/session-llm-route.js';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { createCronTurnAgent } from '../../src/daemon/cron-agent-factory.js';

const route = { apiKey: 'fixture-a', baseURL: 'https://a.invalid/v1', model: 'sun' };
afterEach(() => {
  vi.restoreAllMocks();
  resetMultiAgentSystem();
});

it('isolates busy multi-agent sessions even on the same endpoint', () => {
  const get = (key: string) => getMultiAgentSystem(key, route.baseURL, undefined, route.model);
  const a = {};
  const b = {};
  const first = runInSession(a, () => get(route.apiKey));
  vi.spyOn(first, 'isBusy').mockReturnValue(true);
  const dispose = vi.spyOn(first, 'dispose');
  expect.soft(runInSession(b, () => get('fixture-b')) === first).toBe(false);
  expect.soft(runInSession(b, () => get(route.apiKey)) === first).toBe(false);
  expect(dispose).not.toHaveBeenCalled();
});

it('runs a direct server tool in its own session', async () => {
  let seen;
  const owner = Object.assign(Object.create(CodeBuddyAgent.prototype), {
    toolHandler: { executeTool: async () => { await Promise.resolve(); seen = getSessionLlmRoute(); } },
  });
  runDetached(() => publishSessionLlmRoute(owner, () => route));
  await owner.executeToolByName('reason');
  expect(seen).toEqual(route);
  expect(getSessionLlmRoute()).toBeNull();
});

it('keeps scheduled agents out of the process default', () => {
  const agent = createCronTurnAgent(route.apiKey, route.baseURL, route.model, 2, false);
  try { expect(getSessionLlmRoute()).toBeNull(); }
  finally { agent.releaseInstanceResources(); }
});
