import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientCommandDispatcher, type ClientCommandContext } from '../../src/commands/client-dispatcher.js';
import { updateCurrentModel } from '../../src/utils/model-config.js';
vi.mock('../../src/utils/model-config.js', () => ({ updateCurrentModel: vi.fn() }));
import type { ChatEntry } from '../../src/agent/codebuddy-agent.js';

function createContext(): ClientCommandContext & { entries: ChatEntry[] } {
  let entries: ChatEntry[] = [];
  const context = {
    entries,
    agent: {
      getClient: vi.fn(() => ({})),
      getContextStats: vi.fn(() => ({})),
      formatContextStats: vi.fn(() => 'context stats'),
      getCurrentModel: vi.fn(() => 'test-model'),
      getContextMemoryMetrics: vi.fn(() => ({
        summaryCount: 0,
        summaryTokens: 0,
        peakMessageCount: 0,
        compressionCount: 0,
        totalTokensSaved: 0,
        lastCompressionTime: null,
        warningsTriggered: 0,
      })),
      getCompressionStats: vi.fn(() => ({
        totalCompressions: 0,
        totalTokensSaved: 0,
        averageCompressionRatio: 1,
        lastCompression: null,
        archivesAvailable: 0,
        lastStrategiesUsed: [],
      })),
      getContextBudgetBreakdown: vi.fn(() => ({})),
      setModel: vi.fn(),
      clearChat: vi.fn(),
      executeBashCommand: vi.fn(),
    },
    chatHistory: [],
    setChatHistory: vi.fn((update: ChatEntry[] | ((prev: ChatEntry[]) => ChatEntry[])) => {
      entries = typeof update === 'function' ? update(entries) : update;
      context.entries = entries;
    }),
    setIsProcessing: vi.fn(),
    setIsStreaming: vi.fn(),
    setTokenCount: vi.fn(),
    setProcessingTime: vi.fn(),
    processingStartTime: { current: 123 },
    setInput: vi.fn(),
    clearInput: vi.fn(),
    resetHistory: vi.fn(),
    setShowModelSelection: vi.fn(),
    setSelectedModelIndex: vi.fn(),
    availableModels: [{ model: 'test-model' }],
    processUserMessage: vi.fn(),
  } as unknown as ClientCommandContext & { entries: ChatEntry[] };
  return context;
}

describe('ClientCommandDispatcher slash fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['/exit', '/quit'])('unmounts Ink before finalizing %s', async input => {
    const exitApp = vi.fn();
    vi.stubEnv('CODEBUDDY_LEARNING_FINALIZE', 'true');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      await ClientCommandDispatcher.dispatch(input, { ...createContext(), exitApp });
      expect(exit).not.toHaveBeenCalled();
      expect(exitApp).toHaveBeenCalledOnce();
    } finally { exit.mockRestore(); vi.unstubAllEnvs(); }
  });

  it('leaves ordinary prompts that begin with a shell command for the agent loop', async () => {
    const context = createContext();

    const handled = await ClientCommandDispatcher.dispatch('find all failing tests', context);

    expect(handled).toBe(false);
    expect(context.agent.executeBashCommand).not.toHaveBeenCalled();
  });

  it('retains the explicit shell prefix', async () => {
    const context = createContext();
    vi.mocked(context.agent.executeBashCommand).mockResolvedValue({ success: true, output: 'ok' });
    expect(await ClientCommandDispatcher.dispatch('!pwd', context)).toBe(true);
    expect(context.agent.executeBashCommand).toHaveBeenCalledWith('pwd');
  });

  it('turns an unknown slash command into a visible non-blocking assistant message', async () => {
    const context = createContext();

    const handled = await ClientCommandDispatcher.dispatch('/does-not-exist', context);

    expect(handled).toBe(true);
    expect(context.entries).toHaveLength(1);
    expect(context.entries[0]?.content).toContain('Unknown command: /does-not-exist');
    expect(context.clearInput).toHaveBeenCalled();
    expect(context.setIsProcessing).toHaveBeenCalledWith(false);
    expect(context.setIsStreaming).toHaveBeenCalledWith(false);
    expect(context.setTokenCount).toHaveBeenCalledWith(0);
    expect(context.setProcessingTime).toHaveBeenCalledWith(0);
    expect(context.processingStartTime.current).toBe(0);
    expect(context.processUserMessage).not.toHaveBeenCalled();
  });

  it('does not announce the removed batch-review command', async () => {
    const context = createContext();

    const handled = await ClientCommandDispatcher.dispatch('/batch-review', context);

    expect(handled).toBe(true);
    expect(context.entries).toHaveLength(1);
    expect(context.entries[0]?.content).toContain('Unknown command: /batch-review');
    expect(context.entries[0]?.content).not.toContain('registered but has no conversation-loop handler yet');
    expect(context.clearInput).toHaveBeenCalledTimes(1);
  });
  it.each(['/model', '/models'])('%s opens the model picker without calling an LLM', async command => {
    const context = createContext();
    await ClientCommandDispatcher.dispatch(command, context);
    expect(context.setShowModelSelection).toHaveBeenCalledWith(true);
    expect(context.processUserMessage).not.toHaveBeenCalled();
  });
  it.each(['/model', '/models'])('%s changes the running agent, then saves the choice', async command => {
    const context = createContext();
    await ClientCommandDispatcher.dispatch(`${command} custom-model`, context);
    expect(context.agent.setModel).toHaveBeenCalledWith('custom-model');
    expect(updateCurrentModel).toHaveBeenCalledWith('custom-model', undefined);
    expect(context.entries[0]?.content).toContain('Switched to model: custom-model');
    expect(context.processUserMessage).not.toHaveBeenCalled();
  });
  it.each([
    [{ getCurrentProvider: () => 'openai' }, 'openai'],
    // An Ollama on another machine is known by its address only.
    [{ getCurrentProvider: () => 'custom', getBaseURL: () => 'http://192.0.2.1:11434/v1' }, 'ollama'],
    // A server that nobody knows owns its models: without an owner, one would replace the choice of another provider.
    [{ getCurrentProvider: () => 'custom', getBaseURL: () => 'http://192.0.2.9/v1' }, 'custom'],
  ])('saves the model with the provider in use (%#)', async (client, provider) => {
    vi.stubEnv('OLLAMA_HOST', 'http://192.0.2.1:11434');
    const context = createContext();
    vi.mocked(context.agent.getClient).mockReturnValue(client as ReturnType<typeof context.agent.getClient>);
    await ClientCommandDispatcher.dispatch('/model custom-model', context);
    expect(updateCurrentModel).toHaveBeenLastCalledWith('custom-model', provider);
    vi.unstubAllEnvs();
  });
  it('/new changes the running agent and saves the choice for its provider, like /model', async () => {
    const context = createContext();
    vi.mocked(context.agent.getClient).mockReturnValue({ getCurrentProvider: () => 'openai' } as ReturnType<typeof context.agent.getClient>);
    const before = process.env.GROK_MODEL;
    await ClientCommandDispatcher.dispatch('/new gpt-7-nova', context);
    expect(context.agent.setModel).toHaveBeenCalledWith('gpt-7-nova');
    expect(updateCurrentModel).toHaveBeenCalledWith('gpt-7-nova', 'openai');
    expect(context.entries.map(entry => entry.content).join('\n')).toMatch(/Switched to model: gpt-7-nova[\s\S]*New conversation started/);
    expect(process.env.GROK_MODEL).toBe(before);
    await ClientCommandDispatcher.dispatch('/new', context);
    expect(context.agent.setModel).toHaveBeenCalledTimes(1);
  });
  it.each(['/model', '/new'])('%s keeps the choice active in the session when it cannot be saved', async command => {
    const context = createContext();
    vi.mocked(updateCurrentModel).mockImplementationOnce(() => { throw new Error('read-only disk'); });
    await ClientCommandDispatcher.dispatch(`${command} custom-model`, context);
    expect(context.agent.setModel).toHaveBeenLastCalledWith('custom-model');
    expect(context.entries.map(entry => entry.content).join('\n')).toMatch(/custom-model\. Could not save the preference: read-only disk/);
  });
  it('accepts an Ollama tag whose family also exists in the cloud', async () => {
    const context = createContext();
    vi.mocked(context.agent.getClient).mockReturnValue({ getCurrentProvider: () => 'ollama' } as ReturnType<typeof context.agent.getClient>);
    await ClientCommandDispatcher.dispatch('/model gpt-oss:20b', context);
    expect(context.agent.setModel).toHaveBeenCalledWith('gpt-oss:20b');
    expect(updateCurrentModel).toHaveBeenCalledWith('gpt-oss:20b', 'ollama');
  });
  it('reports a rejected model without announcing success or saving it', async () => {
    const context = createContext();
    vi.mocked(context.agent.setModel).mockImplementation(() => { throw new Error('Model rejected'); });
    await ClientCommandDispatcher.dispatch('/model rejected-model', context);
    expect(context.entries[0]?.content).toContain('Model rejected');
    expect(updateCurrentModel).not.toHaveBeenCalled();
  });
  it('shows the live model in /status', async () => {
    const context = createContext();
    await ClientCommandDispatcher.dispatch('/status', context);
    expect(context.entries.map(entry => entry.content).join('\n')).toContain('test-model');
    expect(context.processUserMessage).not.toHaveBeenCalled();
  });

  it('clears both the visible transcript and the agent conversation', async () => {
    const context = createContext();
    await ClientCommandDispatcher.dispatch('/clear', context);
    expect(context.agent.clearChat).toHaveBeenCalledTimes(1);
    expect(context.entries).toEqual([]);
    expect(context.resetHistory).toHaveBeenCalled();
    expect(context.processUserMessage).not.toHaveBeenCalled();
  });
  it.each(['/help', '/cost', '/context', '/tools'])('%s returns a local useful response', async command => {
    const context = createContext();
    await ClientCommandDispatcher.dispatch(command, context);
    const output = context.entries.map(entry => entry.content).join('\n');
    expect(output.length).toBeGreaterThan(20);
    expect(output).not.toMatch(/Command failed|Unknown command|no conversation-loop handler|Error listing tools/);
    expect(context.processUserMessage).not.toHaveBeenCalled();
    expect(context.clearInput).toHaveBeenCalled();
  });

  it.each([
    // Another family, an API model of the same vendor, a name no list knows yet.
    ['chatgpt', 'gpt-4o', 'looks like a model of OpenAI, not of ChatGPT'],
    ['chatgpt', 'gpt-7-nova', 'is not in the list of ChatGPT'],
    ['chatgpt', 'claude-opus-5-5', 'looks like a model of Claude (Anthropic)'],
    ['openai', 'gemini-2.5-pro', 'looks like a model of'],
    ['openai', 'qwen3:8b', 'looks like a model of Ollama'],
    ['ollama', 'gpt-7-nova', 'looks like a model of OpenAI'],
    ['grok', 'colossus-1', 'is not in the list of'],
    // Known there, or on a server that has no list.
    ['chatgpt', 'gpt-6-sol', undefined],
    ['claude-cli', 'claude-opus-6', undefined],
    ['ollama', 'gpt-oss:20b', undefined],
    ['custom', 'anything', undefined],
  ])('on %s, /model, /new and the picker accept %s and only warn', async (provider, model, warning) => {
    for (const command of ['/model', '/new', '/models']) {
      const context = createContext();
      vi.mocked(context.agent.getClient).mockReturnValue({ getCurrentProvider: () => provider } as ReturnType<typeof context.agent.getClient>);
      await ClientCommandDispatcher.dispatch(`${command} ${model}`, context);
      expect(context.agent.setModel).toHaveBeenCalledWith(model);
      expect(updateCurrentModel).toHaveBeenLastCalledWith(model, provider);
      const text = context.entries.map(entry => entry.content).join('\n');
      expect(text).toContain(`Switched to model: ${model}`);
      if (warning) expect(text).toContain(`Warning: ${model} ${warning}`);
      else expect(text).not.toContain('Warning');
    }
  });

});
