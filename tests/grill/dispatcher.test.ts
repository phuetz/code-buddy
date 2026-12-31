import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyResponse } from '../../src/codebuddy/client.js';
import { ClientCommandDispatcher, type ClientCommandContext } from '../../src/commands/client-dispatcher.js';
import { getEnhancedCommandHandler, resetEnhancedCommandHandler } from '../../src/commands/enhanced-command-handler.js';

afterEach(() => resetEnhancedCommandHandler());

describe('TUI grill boundary through real command dispatch', () => {
  it('owns plain answers and blocks shell and other command execution until cancellation', async () => {
    const response: CodeBuddyResponse = { choices: [{ message: { role: 'assistant', content: JSON.stringify({
      questions: [
        { id: 'Q1', question: 'Application locale ?', recommended: 'Locale', dependsOn: [] },
        { id: 'Q2', question: 'Stockage JSON ?', recommended: 'JSON', dependsOn: ['Q1'] },
      ], steps: ['Créer src/app.ts et ajouter les tests unitaires correspondants.'],
    }) }, finish_reason: 'stop' }] };
    const client = { chat: vi.fn().mockResolvedValue(response) };
    const setChatHistory = vi.fn();
    const context = {
      agent: { getClient: () => client }, chatHistory: [], setChatHistory,
      setIsProcessing: vi.fn(), setIsStreaming: vi.fn(), setTokenCount: vi.fn(),
      setProcessingTime: vi.fn(), processingStartTime: { current: 0 },
      setInput: vi.fn(), clearInput: vi.fn(), resetHistory: vi.fn(),
      setShowModelSelection: vi.fn(), setSelectedModelIndex: vi.fn(), availableModels: [],
      processUserMessage: vi.fn(),
    } as unknown as ClientCommandContext;
    expect(await ClientCommandDispatcher.dispatch('/grill Créer une app', context)).toBe(true);
    expect(await ClientCommandDispatcher.dispatch('oui', context)).toBe(true);
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(context.processUserMessage).not.toHaveBeenCalled();
    expect(await ClientCommandDispatcher.dispatch('/aide', context)).toBe(true);
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(await ClientCommandDispatcher.dispatch('!touch forbidden.txt', context)).toBe(true);
    expect(await ClientCommandDispatcher.dispatch('/commit-and-push', context)).toBe(true);
    expect(client.chat).toHaveBeenCalledTimes(2);
    expect(context.processUserMessage).not.toHaveBeenCalled();
    expect(getEnhancedCommandHandler().hasActiveGrill(client as never)).toBe(true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    try {
      expect(await ClientCommandDispatcher.dispatch('/exit', context)).toBe(true);
      expect(exit).toHaveBeenCalledWith(0);
    } finally { exit.mockRestore(); }
    expect(getEnhancedCommandHandler().hasActiveGrill(client as never)).toBe(false);
    expect(await ClientCommandDispatcher.dispatch('new normal prompt', context)).toBe(false);
  });
});
