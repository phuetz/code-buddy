import { afterEach, describe, expect, it, vi } from 'vitest';

const clientCtor = vi.fn();

vi.mock('../../src/codebuddy/client.js', () => ({
  CodeBuddyClient: class {
    constructor(apiKey: string, model?: string, baseURL?: string) {
      clientCtor(apiKey, model, baseURL);
    }
  },
}));

describe('GROK_MODEL at MAS twin sites', () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    delete process.env.GROK_MODEL;
  });

  it('subagent presets and constructors prefer GROK_MODEL over grok-3-latest', async () => {
    process.env.GROK_MODEL = 'qwen3.8:27b';
    const { SubagentManager } = await import('../../src/agent/subagents.js');
    const manager = new SubagentManager('test-key');
    const reviewer = manager.createSubagent('code-reviewer');
    expect(reviewer).not.toBeNull();
    expect(clientCtor).toHaveBeenCalledWith('test-key', 'qwen3.8:27b', undefined);
    clientCtor.mockClear();
    const refactorer = manager.createSubagent('refactorer');
    expect(refactorer).not.toBeNull();
    expect(clientCtor).toHaveBeenCalledWith('test-key', 'qwen3.8:27b', undefined);
    clientCtor.mockClear();
    const documenter = manager.createSubagent('documenter');
    expect(documenter).not.toBeNull();
    expect(clientCtor).toHaveBeenCalledWith('test-key', 'qwen3.8:27b', undefined);
  });

  it('architect-mode, repair-engine and extended-thinking prefer GROK_MODEL', async () => {
    process.env.GROK_MODEL = 'qwen3.8:27b';
    const { ArchitectMode } = await import('../../src/agent/architect-mode.js');
    new ArchitectMode('test-key');
    expect(clientCtor.mock.calls.some((call) => call[1] === 'qwen3.8:27b')).toBe(true);
    clientCtor.mockClear();

    const { RepairEngine } = await import('../../src/agent/repair/repair-engine.js');
    new RepairEngine({}, 'test-key');
    expect(clientCtor).toHaveBeenCalledWith('test-key', 'qwen3.8:27b', undefined);
    clientCtor.mockClear();

    const { ExtendedThinkingEngine } = await import('../../src/agent/thinking/extended-thinking.js');
    new ExtendedThinkingEngine('test-key');
    expect(clientCtor).toHaveBeenCalledWith('test-key', 'qwen3.8:27b', undefined);
  });

  it('CodeReviewTool prefers GROK_MODEL at the address of GROK_BASE_URL', async () => {
    process.env.GROK_MODEL = 'qwen3.8:27b';
    vi.stubEnv('GROK_API_KEY', 'test-key');
    vi.stubEnv('GROK_BASE_URL', 'http://127.0.0.1:9/v1');
    const { CodeReviewTool } = await import('../../src/tools/code-review.js');
    const tool = new CodeReviewTool();
    (tool as unknown as { ensureClient: () => unknown }).ensureClient();
    expect(clientCtor.mock.calls.some((call) => call[1] === 'qwen3.8:27b')).toBe(true);
  });
});

it('initializes the LSP server with the configured model and follows editor changes', async () => {
  const initialized = vi.fn();
  const changed = vi.fn();
  const connection = new Proxy({ onInitialized: initialized, onDidChangeConfiguration: changed }, {
    get: (target, key) => Reflect.get(target, key) ?? vi.fn(),
  });
  vi.doMock('vscode-languageserver/node', async () => ({
    ...await vi.importActual<object>('vscode-languageserver/node'),
    createConnection: () => connection,
    TextDocuments: class { listen() {} onDidChangeContent() {} all() { return []; } },
  }));
  vi.stubEnv('GROK_MODEL', 'spring');
  vi.stubEnv('GROK_API_KEY', 'fixture');
  vi.stubEnv('GROK_BASE_URL', 'http://127.0.0.1:9/v1');
  try {
    await import('../../src/lsp/server.js');
    initialized.mock.calls[0]![0]();
    expect(clientCtor).toHaveBeenLastCalledWith('fixture', 'spring', 'http://127.0.0.1:9/v1');
    changed.mock.calls[0]![0]({ settings: { grok: { model: 'winter' } } });
    expect(clientCtor).toHaveBeenLastCalledWith('fixture', 'winter', 'http://127.0.0.1:9/v1');
  } finally {
    vi.doUnmock('vscode-languageserver/node');
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
