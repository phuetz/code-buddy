import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import stringWidth from 'string-width';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';

vi.mock('../../src/hooks/use-input-handler.js', () => ({ useInputHandler: () => ({
  input: '', cursorPosition: 0, autoEditEnabled: false, queuedMessageCount: 0,
  commandSuggestions: [], fileSuggestions: [], availableModels: [],
}) }));
vi.mock('../../src/ui/components/ChatHistory.js', () => ({ ChatHistory: () => null }));
vi.mock('../../src/ui/components/McpStatus.js', () => ({ MCPStatus: () => null }));
vi.mock('../../src/ui/components/ChatInput.js', () => ({ ChatInput: () => null }));
vi.mock('../../src/ui/components/StatusBlock.js', () => ({ StatusBlock: () => null }));
vi.mock('../../src/ui/components/CommandSuggestions.js', () => ({ CommandSuggestions: () => null }));
vi.mock('../../src/ui/components/FileAutocomplete.js', () => ({ FileAutocomplete: () => null }));
vi.mock('../../src/ui/components/ModelSelection.js', () => ({ ModelSelection: () => null }));
import ChatInterface from '../../src/ui/components/ChatInterface.js';

async function frame(columns: number, enabled = true, cost = 1.23, empty = false, advisorCosts?: { executor: number; advisor: number }): Promise<string> {
  vi.stubEnv('CODEBUDDY_FOOTER_COST_CONTEXT', enabled ? 'true' : 'false');
  const output = new PassThrough() as PassThrough & { columns: number; isTTY: boolean };
  output.columns = columns;
  output.isTTY = false;
  let captured = '';
  output.on('data', chunk => { captured += chunk.toString(); });
  const agent = {
    getSessionBannerInfo: async () => ({ tools: 42, skills: 3, mcp: 2, contextWindow: 128000 }),
    getMode: () => 'code', getCurrentModel: () => 'model',
    getClient: () => ({ getProviderName: () => 'provider' }),
    isYoloModeEnabled: () => false, getSessionCost: () => cost,
    getAdvisorCostBreakdown: () => advisorCosts,
    getContextStats: () => ({ totalTokens: 400, maxTokens: 1000, usagePercent: 40 }),
  } as unknown as CodeBuddyAgent;
  const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (mode: boolean) => void };
  input.isTTY = true;
  input.setRawMode = () => {};
  Object.assign(input, { ref: () => input, unref: () => input });
  const app = render(<ChatInterface agent={agent} initialHistory={empty ? [] : [{ type: 'user', content: 'test', timestamp: new Date() }]} />, { stdout: output, stdin: input, exitOnCtrlC: false, patchConsole: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  app.unmount();
  return captured.replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'), '').trimEnd();
}

describe('pied de page Ink', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('sépare les coûts exécutant et conseiller même sans le pied de page optionnel', async () => {
    const rendered = await frame(180, false, 0.03, false, { executor: 0.01, advisor: 0.02 });
    expect(rendered).toContain('exécutant $0.0100');
    expect(rendered).toContain('conseiller $0.0200');
  });
  it('affiche le coût et le remplissage du contexte sur la dernière ligne', async () => {
    const last = (await frame(120)).split('\n').at(-1);
    expect(last).toContain('$1.23');
    expect(last).toContain('40%');
  });
  it('conserve le pied de page historique lorsque l’option est désactivée', async () => {
    const last = (await frame(120, false)).split('\n').at(-1);
    expect(last).not.toContain('$1.23');
    expect(last).not.toContain('40%');
  });
  it('affiche un petit montant en dollars sans unité ambiguë', async () => {
    expect((await frame(80, true, 0.003819)).split('\n').at(-1)).toContain('$0.003819');
    expect((await frame(80, true, 0.000000001)).split('\n').at(-1)).toContain('$<0.00000001');
    expect((await frame(80, true, 0)).split('\n').at(-1)).toContain('$0.00');
  });
  it('ne déborde pas à 80 colonnes', async () => {
    const lines = (await frame(80)).split('\n');
    expect(lines.at(-1)).toContain('$1.23');
    expect(lines.at(-1)).toContain('40%');
    expect(Math.max(...lines.map(stringWidth))).toBeLessThanOrEqual(80);
  });
});

it('shows loaded capabilities in the real ChatInterface startup banner', async () => {
  vi.stubEnv('CODEBUDDY_CLI_VERSION', '2.3.0');
  vi.stubEnv('CODEBUDDY_SESSION_BANNER', 'true');
  const output = await frame(120, false, 0, true);
  for (const expected of ['Code Buddy v2.3.0', 'provider', 'model', '42 outils', '3 skills', '2 MCP', '128,000']) {
    expect(output).toContain(expected);
  }
});
