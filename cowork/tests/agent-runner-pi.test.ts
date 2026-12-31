import { describe, expect, it, vi } from 'vitest';

const { refusal, execute } = vi.hoisted(() => ({ refusal: vi.fn(), execute: vi.fn() }));
vi.mock('../../src/security/imported-skill-host.js', () => ({ importedHostRefusal: refusal, assertHostLaunch: vi.fn() }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execFileSync: execute,
}));
vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('../src/main/utils/shell-resolver', () => ({ getDefaultShell: () => '/bin/sh' }));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
vi.mock('@mariozechner/pi-coding-agent', () => ({}));
vi.mock('../src/main/claude/shared-auth', () => ({}));
vi.mock('../src/main/config/config-store', () => ({}));
vi.mock('../src/main/mcp/mcp-config-store', () => ({}));
import { readFileSync } from 'node:fs';
import path from 'node:path';

const agentRunnerPath = path.resolve(process.cwd(), 'src/main/claude/agent-runner.ts');
const agentRunnerContent = readFileSync(agentRunnerPath, 'utf8');

describe('ClaudeAgentRunner pi-coding-agent integration', () => {
  it('keeps packaged PATH enrichment retryable when host execution is refused', () => {
    const start = agentRunnerContent.indexOf('async function enrichProcessPathForBuild');
    const body = agentRunnerContent.slice(start, agentRunnerContent.indexOf('\n}', start));
    const guard = body.indexOf('if (importedHostRefusal()) return;');
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(body.indexOf('execFileSync('));
    expect(body.indexOf('pathEnriched = true')).toBeGreaterThan(guard);
    expect(body.lastIndexOf('pathEnriched = true')).toBeGreaterThan(body.lastIndexOf('execFileSync('));
  });

  it.each(['linux', 'win32'])('retries packaged PATH after initial and late refusals on %s', async platform => {
    vi.resetModules();
    const { enrichProcessPathForBuild } = await import('../src/main/claude/agent-runner');
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    const windows = platform === 'win32';
    const current = windows ? 'C:\\base' : '/base';
    const restored = windows ? 'D:\\tools' : '/tools';
    const delimiter = windows ? ';' : ':';
    try {
      Object.defineProperty(process, 'platform', { ...original, value: platform });
      Object.defineProperty(process, 'resourcesPath', { configurable: true, value: path.join(process.cwd(), 'missing-bundle') });
      vi.stubEnv('PATH', current);
      execute.mockReturnValue(restored + delimiter + current);
      const denied = { success: false, error: 'refused' };
      refusal.mockReturnValueOnce(denied).mockReturnValueOnce(undefined).mockReturnValueOnce(denied);
      await enrichProcessPathForBuild();
      await enrichProcessPathForBuild();
      expect(execute).not.toHaveBeenCalled();
      expect(process.env.PATH).toBe(current);
      await enrichProcessPathForBuild();
      expect(process.env.PATH).toBe(restored + delimiter + current);
      expect(execute).toHaveBeenCalledWith(windows ? 'powershell.exe' : '/bin/sh',
        expect.arrayContaining([windows ? '-NoProfile' : '-l']), expect.objectContaining({ timeout: 5000 }));
      await enrichProcessPathForBuild();
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      Object.defineProperty(process, 'platform', original);
      if (resources) Object.defineProperty(process, 'resourcesPath', resources);
      else Reflect.deleteProperty(process, 'resourcesPath');
    }
  });

  it('avoids dynamic re-import shadowing for config store singletons', () => {
    expect(agentRunnerContent).toContain(
      "import { mcpConfigStore } from '../mcp/mcp-config-store'"
    );
    expect(agentRunnerContent).not.toContain(
      "const { configStore } = await import('../config/config-store')"
    );
    expect(agentRunnerContent).not.toContain(
      "const { mcpConfigStore } = await import('../mcp/mcp-config-store')"
    );
  });

  it('keeps MCP config build resilient', () => {
    expect(agentRunnerContent).toContain('function safeStringify');
    expect(agentRunnerContent).toContain('Failed to prepare MCP server config, skipping server');
  });

  it('routes pi-coding-agent MCP calls through the AgentBase production gate', () => {
    expect(agentRunnerContent).toContain("import { AgentBaseBridge } from '../mcp/agentbase-bridge'");
    const executeStart = agentRunnerContent.indexOf('async execute(_toolCallId, params');
    const executeEnd = agentRunnerContent.indexOf('return toolDef;', executeStart);
    const executeBlock = agentRunnerContent.slice(executeStart, executeEnd);
    expect(executeBlock).toContain('await agentBase.invoke({');
    expect(executeBlock).not.toContain('mcpManager.callTool(');
    expect(executeBlock).toContain("throw new Error(invocation.error ?? 'AgentBase denied");
  });

  it('uses standard markdown link guidance for sources citations', () => {
    expect(agentRunnerContent).toContain(
      'otherwise use standard Markdown links: [Title](https://claude.ai/chat/URL)'
    );
  });

  it('avoids duplicating the current user prompt in contextual history assembly', () => {
    expect(agentRunnerContent).toContain('const conversationMessages = existingMessages');
    // Image-containing messages are filtered out individually (not skipping entire history)
    expect(agentRunnerContent).toContain('const textOnlyMessages = conversationMessages');
    expect(agentRunnerContent).toContain('textOnlyMessages.slice(0, -1)');
    expect(agentRunnerContent).toContain(
      "textOnlyMessages[textOnlyMessages.length - 1]?.role === 'user'"
    );
  });

  it('keeps MCP server logging compact unless full debug logging is enabled', () => {
    expect(agentRunnerContent).toContain("log('[ClaudeAgentRunner] Final mcpServers summary:'");
    expect(agentRunnerContent).toContain("if (process.env.COWORK_LOG_SDK_MESSAGES_FULL === '1') {");
    expect(agentRunnerContent).toContain("log('[ClaudeAgentRunner] Final mcpServers config:'");
  });

  it('summarizes noisy SDK message updates instead of logging every text delta', () => {
    expect(agentRunnerContent).toContain('const streamEventCounts = new Map<string, number>();');
    expect(agentRunnerContent).toContain(
      "if (updateType !== 'text_delta' && updateType !== 'thinking_delta') {"
    );
    expect(agentRunnerContent).toContain("'[ClaudeAgentRunner] Event: message_end'");
    expect(agentRunnerContent).toContain('messageUpdateCounts: getStreamEventSummary()');
    expect(agentRunnerContent).toContain("if (process.env.COWORK_LOG_SDK_MESSAGES_FULL === '1') {");
    expect(agentRunnerContent).toContain("'[ClaudeAgentRunner] message_end raw message:'");
  });

  it('feeds streamed thinking into the shared reasoning capture path', () => {
    expect(agentRunnerContent).toContain(
      "import { createReasoningCapture } from '../reasoning/reasoning-capture'"
    );
    expect(agentRunnerContent).toContain(
      "import { getReasoningBridge } from '../reasoning/reasoning-bridge'"
    );
    expect(agentRunnerContent).toContain('const reasoningCapture = createReasoningCapture({');
    expect(agentRunnerContent).toContain('reasoningCapture.push(parsed.thinking);');
    expect(agentRunnerContent).toContain('reasoningCapture.push(ame.delta);');
    expect(agentRunnerContent).toContain('reasoningCapture.push(flushed.thinking);');
    expect(agentRunnerContent).toContain('reasoningCapture.complete(streamedText || undefined);');
  });

  it('reuses the shared user-facing error helper', () => {
    expect(agentRunnerContent).toContain(
      "import { resolveMessageEndPayload, toUserFacingErrorText } from './agent-runner-message-end'"
    );
    expect(agentRunnerContent).toContain(
      'const errorText = toUserFacingErrorText(toErrorText(error));'
    );
  });

  it('uses pi DefaultResourceLoader with additionalSkillPaths and appendSystemPrompt', () => {
    expect(agentRunnerContent).toContain('additionalSkillPaths: skillPaths');
    expect(agentRunnerContent).toContain('appendSystemPrompt: coworkAppendPrompt');
    expect(agentRunnerContent).not.toContain('systemPromptOverride');
  });

  it('recreates cached pi sessions when the runtime signature changes', () => {
    expect(agentRunnerContent).toContain(
      "import { buildPiSessionRuntimeSignature } from './pi-session-runtime'"
    );
    expect(agentRunnerContent).toContain(
      'const sessionRuntimeSignature = buildPiSessionRuntimeSignature({'
    );
    expect(agentRunnerContent).toContain(
      'cachedSession.runtimeSignature !== sessionRuntimeSignature'
    );
    expect(agentRunnerContent).toContain('Runtime changed, recreating cached pi session:');
    expect(agentRunnerContent).toContain('runtimeSignature: sessionRuntimeSignature');
  });

  it('uses the normalized route protocol so openrouter follows the openai-compatible path', () => {
    expect(agentRunnerContent).toContain('resolvePiRouteProtocol');
    expect(agentRunnerContent).toContain('const configProtocol = resolvePiRouteProtocol(');
    expect(agentRunnerContent).toContain('resolveSyntheticPiModelFallback');
  });

  it('nudges the model to proceed with reasonable assumptions', () => {
    expect(agentRunnerContent).toContain('proceed immediately with reasonable assumptions');
    expect(agentRunnerContent).toContain('within two days');
    expect(agentRunnerContent).toContain('most recent two relevant publication days');
  });

  it('does not reference removed AskUserQuestion or TodoWrite tools', () => {
    expect(agentRunnerContent).not.toContain('AskUserQuestion');
    expect(agentRunnerContent).not.toContain('TodoWrite');
    expect(agentRunnerContent).not.toContain('pendingQuestions');
  });

  it('chat-first behavioral rules are present', () => {
    expect(agentRunnerContent).toContain('CHAT FIRST');
    expect(agentRunnerContent).toContain(
      'Do NOT create, write, or edit files unless the user explicitly asks'
    );
    expect(agentRunnerContent).toContain('START DOING IT');
  });
});
