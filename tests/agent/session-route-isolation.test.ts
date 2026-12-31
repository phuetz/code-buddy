/**
 * Several sessions in one process: each turn sees the route of its own agent, and
 * a second agent neither replaces nor removes the route of the first one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import {
  getSessionLlmRoute,
  publishSessionLlmRoute,
  releaseSessionLlmRoute,
  runDetached,
  runInSession,
  setSessionLlmRoute,
  streamInSession,
} from '../../src/providers/session-llm-route.js';

const A = { apiKey: 'cle-a', model: 'modele-a', baseURL: 'https://a.invalid/v1' };
const B = { apiKey: 'cle-b', model: 'modele-b', baseURL: 'https://b.invalid/v1' };
const agents: CodeBuddyAgent[] = [];
const agent = (route: typeof A) => {
  const created = new CodeBuddyAgent(route.apiKey, route.baseURL, route.model, 2);
  agents.push(created);
  return created;
};
/** Route seen by the code of the turn, for each model request. */
let seen: Array<{ asked: string; route: string | undefined }>;

beforeEach(() => {
  setSessionLlmRoute(null);
  seen = [];
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'off');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith('/chat/completions')) return new Response('{}', { status: 404 });
    // Let the other session run in between.
    await new Promise(resolve => setTimeout(resolve, 20));
    const body = JSON.parse(String(init?.body)) as { model: string; stream?: boolean };
    seen.push({ asked: body.model, route: getSessionLlmRoute()?.model });
    const answer = { role: 'assistant', content: 'ok' };
    if (!body.stream) return Response.json({ id: 'x', model: body.model, choices: [{ index: 0, message: answer, finish_reason: 'stop' }] });
    const chunk = (choice: object) => `data: ${JSON.stringify({ id: 'x', model: body.model, choices: [{ index: 0, ...choice }] })}\n\n`;
    return new Response(`${chunk({ delta: answer })}${chunk({ delta: {}, finish_reason: 'stop' })}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
});
afterEach(() => {
  for (const one of agents.splice(0)) one.dispose({ skipSessionLearning: true });
  setSessionLlmRoute(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('two agents in one process', () => {
  it('each turn sees its own route, at the same time, streamed or not', async () => {
    const first = agent(A);
    const second = agent(B);
    const read = async (one: CodeBuddyAgent) => { for await (const _ of one.processUserMessageStream('Bonjour')) { /* read */ } };
    await Promise.all([first.processUserMessage('Bonjour'), read(second)]);
    await Promise.all([read(first), second.processUserMessage('Encore')]);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const one of seen) expect(one.route).toBe(one.asked);
    expect(new Set(seen.map(one => one.asked))).toEqual(new Set(['modele-a', 'modele-b']));
  });

  it('a second agent of the same service neither replaces nor removes the first', () => {
    const main = agent(A);
    const child = agent({ ...A, model: 'modele-enfant' });
    expect(getSessionLlmRoute()?.model).toBe('modele-a');
    child.dispose({ skipSessionLearning: true });
    expect(getSessionLlmRoute()?.model).toBe('modele-a');
    main.setModel('modele-suivant');
    expect(getSessionLlmRoute()?.model).toBe('modele-suivant');
  });

  it('a scheduled job gives its route back when it ends', () => {
    const job = agent(B);
    expect(getSessionLlmRoute()?.model).toBe('modele-b');
    job.releaseInstanceResources();
    expect(getSessionLlmRoute()).toBeNull();
  });

  it('follows a model changed for one turn, without a new publication', () => {
    const main = agent(A);
    main.getClient().setModel('modele-du-tour');
    expect(getSessionLlmRoute()?.model).toBe('modele-du-tour');
  });
});

describe('the scope of a session', () => {
  it('a session of a server never serves outside its turns, nor does an agent created during one', () => {
    const client = {};
    const child = {};
    runDetached(() => publishSessionLlmRoute(client, () => A));
    expect(getSessionLlmRoute()).toBeNull();
    runInSession(client, () => {
      publishSessionLlmRoute(child, () => B);
      expect(getSessionLlmRoute()).toEqual(A);
    });
    expect(getSessionLlmRoute()).toBeNull();
    expect(runInSession(child, () => getSessionLlmRoute())).toEqual(B);
    releaseSessionLlmRoute(child);
    expect(runInSession(client, () => getSessionLlmRoute())).toEqual(A);
  });

  it('a stream left early closes its source', async () => {
    const owner = {};
    publishSessionLlmRoute(owner, () => A);
    let closed: string | undefined;
    const source = async function* () {
      try { yield 1; yield 2; } finally { closed = getSessionLlmRoute()?.model; }
    };
    for await (const value of streamInSession(owner, source())) { expect(value).toBe(1); break; }
    expect(closed).toBe('modele-a');
    releaseSessionLlmRoute(owner);
  });
});
