import { afterEach, expect, it, vi } from 'vitest';
import { SelfDescribeTool } from '../../src/tools/registry/self-describe-tools.js';
import { injectInitialContext } from '../../src/agent/execution/context-pipeline.js';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';

afterEach(() => vi.unstubAllEnvs());

it('reads the installed map and current switches, proposes activation without changing them', async () => {
  const tool = new SelfDescribeTool();
  vi.stubEnv('CODEBUDDY_DIFF_REVIEW', 'off');
  const off = await tool.execute({ focus: 'revue de diff' });
  expect(off.output).toContain('CODEBUDDY_DIFF_REVIEW=static');
  expect(off.output).toContain('Proposer');
  expect(process.env.CODEBUDDY_DIFF_REVIEW).toBe('off');
  vi.stubEnv('CODEBUDDY_DIFF_REVIEW', 'full');
  const on = await tool.execute({ focus: 'revue de diff' });
  expect(on.data).toMatchObject({ features: expect.arrayContaining([
    expect.objectContaining({ id: 'porte-revue-diff', enabled: true }),
    expect.objectContaining({ id: 'boucle-agentique', enabled: true }),
  ]) });
});

it('requires parent switches and never returns configured paths or credentials', async () => {
  vi.stubEnv('CODEBUDDY_SENSORY', 'false');
  vi.stubEnv('CODEBUDDY_SENSORY_CAMERA', 'true');
  vi.stubEnv('CODEBUDDY_SENSORY_TOKEN', 'fixture-hidden-value');
  vi.stubEnv('CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT', 'fixture-hidden-path');
  const result = await new SelfDescribeTool().execute({ focus: 'caméra' });
  expect(result.data).toMatchObject({ features: expect.arrayContaining([
    expect.objectContaining({ id: 'perception-yeux', enabled: false }),
    expect.objectContaining({ id: 'outils-distants', enabled: true }),
  ]) });
  expect(JSON.stringify(result)).not.toContain('fixture-hidden');
});

async function initial(message: string, isolatedSharedHost = false) {
  const messages: CodeBuddyMessage[] = [];
  await injectInitialContext(messages, {
    message, cwd: process.cwd(), isolatedSharedHost, includeSessionHandoff: false,
    ctxLevel: { workspace: false, lessons: false, knowledgeGraph: false, decisionMemory: false,
      icmMemory: false, codeGraph: false, docs: false, todo: false },
    loadWorkspaceContext: async () => '', decisionContextProvider: null,
    icmBridgeProvider: null, codeGraphContextProvider: null,
  });
  return messages.filter(m => String(m.content).includes('Optional feature'));
}

it('suggests one relevant disabled feature only on the initial private turn', async () => {
  vi.stubEnv('CODEBUDDY_MOBILE_PWA', undefined);
  const hint = await initial('Installer la PWA mobile');
  expect(hint).toHaveLength(1);
  expect(hint[0]?.content).toContain('CODEBUDDY_MOBILE_PWA=true');
  expect(hint[0]?.content).toContain('never enable');
  expect(process.env.CODEBUDDY_MOBILE_PWA).toBeUndefined();
  expect(await initial('Installer la PWA mobile', true)).toEqual([]);
  expect(await initial('Corriger la page de connexion')).toEqual([]);
  expect(await initial('Lire le document à voix haute')).toEqual([]);
  expect(await initial('Rechercher un savoir-faire')).toEqual([]);
  vi.stubEnv('CODEBUDDY_WORKSPACE', undefined);
  expect(await initial('CODEBUDDY_WORKSPACE')).toHaveLength(1);
  vi.stubEnv('CODEBUDDY_MOBILE_PWA', 'true');
  expect(await initial('Installer la PWA mobile')).toEqual([]);
});

it.each([
  ['Vérifier indépendant et vérification avec revue de diff', 'CODEBUDDY_DIFF_REVIEW=static'],
  ['J’ai déjà CODEBUDDY_MOBILE_PWA, comment activer CODEBUDDY_WORKSPACE ?', 'CODEBUDDY_WORKSPACE=true'],
])('offers the disabled feature even after another match in %s', async (message, setting) => {
  vi.stubEnv('CODEBUDDY_DIFF_REVIEW', 'off');
  vi.stubEnv('CODEBUDDY_MOBILE_PWA', 'true');
  vi.stubEnv('CODEBUDDY_WORKSPACE', undefined);
  const hints = await initial(message);
  expect(hints).toHaveLength(1);
  expect(hints[0]?.content).toContain(setting);
});

it('recognizes the fallback alias and a missing prerequisite without echoing its value', async () => {
  vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', undefined);
  vi.stubEnv('CODEBUDDY_LLM_FAILOVER', undefined);
  vi.stubEnv('CODEBUDDY_SENSORY_SPEECH', undefined);
  vi.stubEnv('CODEBUDDY_SENSORY_SPEAK', 'true');
  expect.soft((await initial('CODEBUDDY_LLM_FAILOVER'))[0]?.content).toContain('CODEBUDDY_PROVIDER_FALLBACK=true');
  const hint = (await initial('CODEBUDDY_SENSORY_SPEECH=fixture-hidden'))[0]?.content;
  expect(hint).toContain('CODEBUDDY_SENSORY_SPEECH=true');
  expect(hint).not.toContain('fixture-hidden');
  vi.stubEnv('CODEBUDDY_LLM_FAILOVER', 'true');
  expect(await initial('CODEBUDDY_LLM_FAILOVER')).toEqual([]);
});
