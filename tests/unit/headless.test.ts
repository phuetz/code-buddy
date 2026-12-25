import { GIT_SAFETY_ARGS } from '../../src/utils/git-safety.js';
/**
 * Tests for Headless Mode Processing
 */

import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import { vi } from 'vitest';
import {
  processPromptHeadless,
  handleCommitAndPushHeadless,
  readPipedInput,
  HeadlessOptions,
} from '../../src/cli/headless';
import { logger } from '../../src/utils/logger.js';

// Mock logger
jest.mock('../../src/utils/logger.js', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

const loggerErrorSpy = logger.error as jest.Mock;

vi.mock('node:child_process', { spy: true });

const { mockAgent, CodeBuddyAgent, mockConfirmService, getConfirmationServiceInstance } =
  vi.hoisted(() => {
    const mockAgent = {
      setSelfHealing: vi.fn(),
      processUserMessage: vi.fn(),
      executeBashCommand: vi.fn(),
    };
    const mockConfirmService = {
      setSessionFlag: vi.fn(),
    };

    return {
      mockAgent,
      CodeBuddyAgent: vi.fn(function CodeBuddyAgentMock() {
        return mockAgent;
      }),
      mockConfirmService,
      getConfirmationServiceInstance: vi.fn(() => mockConfirmService),
    };
  });

vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent,
}));

vi.mock('../../src/utils/confirmation-service.js', () => ({
  ConfirmationService: {
    getInstance: getConfirmationServiceInstance,
  },
}));

describe('headless mode', () => {
  // Spy on console and process
  let consoleLogSpy: jest.SpyInstance;
  let processExitSpy: jest.SpyInstance;

  const defaultOptions: HeadlessOptions = {
    apiKey: 'test-api-key',
    baseURL: 'https://api.x.ai/v1',
    model: 'grok-code-fast-1',
    maxToolRounds: 400,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as unknown as typeof process.exit);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  describe('processPromptHeadless', () => {
    it('should create agent with provided options', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(CodeBuddyAgent).toHaveBeenCalledWith(
        'test-api-key',
        'https://api.x.ai/v1',
        'grok-code-fast-1',
        400
      );
    });

    it('should mark an explicitly chosen model for the agent', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('test prompt', { ...defaultOptions, explicitModel: true });

      expect(CodeBuddyAgent).toHaveBeenCalledWith(
        'test-api-key',
        'https://api.x.ai/v1',
        'grok-code-fast-1',
        400,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        { explicitModel: true },
      );
    });

    it('should disable self-healing when selfHealEnabled is false', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('test prompt', {
        ...defaultOptions,
        selfHealEnabled: false,
      });

      expect(mockAgent.setSelfHealing).toHaveBeenCalledWith(false);
    });

    it('should enable self-healing by default', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('test prompt', defaultOptions);

      // setSelfHealing should not be called with false when selfHealEnabled is true/default
      expect(mockAgent.setSelfHealing).not.toHaveBeenCalledWith(false);
    });

    it('should configure confirmation service for auto-approve', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(getConfirmationServiceInstance).toHaveBeenCalled();
      expect(mockConfirmService.setSessionFlag).toHaveBeenCalledWith('allOperations', true);
    });

    it('should process user message through agent', async () => {
      mockAgent.processUserMessage.mockResolvedValue([]);

      await processPromptHeadless('my test prompt', defaultOptions);

      expect(mockAgent.processUserMessage).toHaveBeenCalledWith(
        'my test prompt',
        { surface: 'cli' },
      );
    });

    it('should output user messages as JSON', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        { type: 'user', content: 'Hello' },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({ role: 'user', content: 'Hello' })
      );
    });

    it('should output assistant messages as JSON', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        { type: 'assistant', content: 'Hi there!' },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({ role: 'assistant', content: 'Hi there!' })
      );
    });

    it('should output assistant messages with tool calls', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        {
          type: 'assistant',
          content: 'Using a tool',
          toolCalls: [
            {
              id: 'call-123',
              function: {
                name: 'read_file',
                arguments: '{"path": "/test/file.ts"}',
              },
            },
          ],
        },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0]);
      expect(output.role).toBe('assistant');
      expect(output.tool_calls).toHaveLength(1);
      expect(output.tool_calls[0].id).toBe('call-123');
      expect(output.tool_calls[0].type).toBe('function');
      expect(output.tool_calls[0].function.name).toBe('read_file');
    });

    it('should output tool results as JSON', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        {
          type: 'tool_result',
          content: 'File content here',
          toolCall: {
            id: 'call-123',
          },
        },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({
          role: 'tool',
          tool_call_id: 'call-123',
          content: 'File content here',
        })
      );
    });

    it('should skip tool results without toolCall reference', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        {
          type: 'tool_result',
          content: 'Orphan result',
          // No toolCall property
        },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      // Should not output anything for orphan tool results
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });

    it('should handle errors and output error message', async () => {
      mockAgent.processUserMessage.mockRejectedValue(new Error('API Error'));

      await expect(
        processPromptHeadless('test prompt', defaultOptions)
      ).rejects.toThrow('process.exit called');

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({ role: 'assistant', content: 'Error: API Error' })
      );
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('should handle non-Error exceptions', async () => {
      mockAgent.processUserMessage.mockRejectedValue('String error');

      await expect(
        processPromptHeadless('test prompt', defaultOptions)
      ).rejects.toThrow('process.exit called');

      expect(consoleLogSpy).toHaveBeenCalledWith(
        JSON.stringify({ role: 'assistant', content: 'Error: String error' })
      );
    });

    it('should process multiple chat entries', async () => {
      mockAgent.processUserMessage.mockResolvedValue([
        { type: 'user', content: 'Question' },
        { type: 'assistant', content: 'Answer' },
        { type: 'user', content: 'Follow up' },
        { type: 'assistant', content: 'More details' },
      ]);

      await processPromptHeadless('test prompt', defaultOptions);

      expect(consoleLogSpy).toHaveBeenCalledTimes(4);
    });
  });

  describe('handleCommitAndPushHeadless', () => {
    let previousDirectory: string;
    let repo: string;

    function git(...args: string[]): string {
      return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
    }

    const push = `git ${GIT_SAFETY_ARGS.join(' ')} push`;
    const run = () => handleCommitAndPushHeadless({ ...defaultOptions, info: message => consoleLogSpy(message) });
    const expectFailure = () => expect(run()).rejects.toThrow('process.exit called');

    beforeEach(() => {
      previousDirectory = process.cwd();
      repo = makeTmpDir('headless-commit-');
      process.chdir(repo);
      git('init', '-q');
      git('config', 'user.name', 'QA');
      git('config', 'user.email', 'qa@example.invalid');
      git('config', 'commit.gpgsign', 'false');
      fs.writeFileSync('note.txt', 'change for the commit\n');
      mockAgent.processUserMessage.mockReset().mockResolvedValue([{ type: 'assistant', content: 'fix: message' }]);
      mockAgent.executeBashCommand.mockReset().mockResolvedValue({ success: true, output: 'Push success' });
    });

    afterEach(() => {
      process.chdir(previousDirectory);
      removeTestDir(repo);
    });

    it('should create agent with provided options', async () => {
      await run();
      expect(CodeBuddyAgent).toHaveBeenCalledWith(defaultOptions.apiKey, defaultOptions.baseURL,
        defaultOptions.model, defaultOptions.maxToolRounds);
    });

    it('should configure confirmation service for auto-approve', async () => {
      await run();
      expect(mockConfirmService.setSessionFlag).toHaveBeenCalledWith('allOperations', true);
    });

    it('should check git status first and report an unreadable working tree', async () => {
      fs.writeFileSync('.git/index', 'invalid index');
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('git status:'));
      expect(mockAgent.processUserMessage).not.toHaveBeenCalled();
      expect(mockAgent.executeBashCommand).not.toHaveBeenCalled();
    });

    it('should exit when no changes to commit', async () => {
      fs.unlinkSync('note.txt');
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Working directory is clean.'));
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('should stage changes with git add', async () => {
      await run();
      expect(git('show', 'HEAD:note.txt')).toBe('change for the commit');
      expect(git('status', '--porcelain')).toBe('');
    });

    it('should exit when git add fails', async () => {
      fs.writeFileSync('.git/index.lock', '');
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('git add:'));
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('should get the staged diff for commit message generation', async () => {
      await run();
      expect(mockAgent.processUserMessage).toHaveBeenCalledWith(
        expect.stringContaining('+change for the commit'), { surface: 'cli' });
    });

    it('should generate commit message using AI', async () => {
      await run();
      expect(mockAgent.processUserMessage).toHaveBeenCalledWith(
        expect.stringContaining('Generate a concise, professional git commit message'), { surface: 'cli' });
    });

    it('should exit when commit message generation fails', async () => {
      mockAgent.processUserMessage.mockResolvedValue([{ type: 'assistant', content: '' }]);
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to generate commit message'));
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('reports the agent turn failure before staging, committing or pushing', async () => {
      git('commit', '--allow-empty', '-qm', 'test: base');
      const head = git('rev-parse', 'HEAD');
      const status = git('status', '--porcelain');
      const gitSpy = vi.mocked(execFileSync);
      gitSpy.mockClear();
      mockAgent.processUserMessage.mockResolvedValue([
        { type: 'assistant', content: 'Draft before the failure' },
        { type: 'assistant', content: 'Sorry, I encountered an error: relay rejected', turnError: 'relay rejected' },
      ]);
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to generate commit message: relay rejected'));
      const commands = gitSpy.mock.calls.flatMap(call => call[1] ?? []);
      expect(commands).not.toContain('add');
      expect(commands).not.toContain('commit');
      expect(mockAgent.executeBashCommand).not.toHaveBeenCalled();
      expect(git('rev-parse', 'HEAD')).toBe(head);
      expect(git('status', '--porcelain')).toBe(status);
      expect(git('remote')).toBe('');
    });

    it('should execute commit with generated message', async () => {
      await run();
      expect(git('log', '-1', '--format=%s')).toBe('fix: message');
    });

    it('passes shell punctuation in a generated message to Git literally', async () => {
      const message = 'fix: $(touch pwned) `id` $HOME \\ back';
      mockAgent.processUserMessage.mockResolvedValue([{ type: 'assistant', content: message }]);
      await run();
      expect(git('log', '-1', '--format=%s')).toBe(message);
      expect(fs.existsSync('pwned')).toBe(false);
    });

    it('should clean commit message by removing surrounding quotes', async () => {
      mockAgent.processUserMessage.mockResolvedValue([{ type: 'assistant', content: '"fix: quoted message"' }]);
      await run();
      expect(git('log', '-1', '--format=%s')).toBe('fix: quoted message');
    });

    it('should stop before pushing when git commit fails', async () => {
      fs.writeFileSync(`.git/${git('symbolic-ref', 'HEAD')}.lock`, '');
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('git commit:'));
      expect(mockAgent.executeBashCommand).not.toHaveBeenCalled();
    });

    it('should push after successful commit', async () => {
      await run();
      expect(mockAgent.executeBashCommand.mock.calls).toEqual([[push]]);
    });

    it('should try push with upstream when regular push fails', async () => {
      mockAgent.executeBashCommand.mockResolvedValueOnce({ success: false, error: 'no upstream branch' });
      await run();
      expect(mockAgent.executeBashCommand.mock.calls).toEqual([[push], [`${push} -u origin HEAD`]]);
    });

    it('should exit when push fails', async () => {
      mockAgent.executeBashCommand.mockResolvedValueOnce({ success: false, error: 'Push denied' });
      await expectFailure();
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('git push: Push denied'));
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    it('should handle exceptions during execution', async () => {
      mockAgent.executeBashCommand.mockRejectedValueOnce(new Error('Network error'));
      await expectFailure();
      expect(loggerErrorSpy).toHaveBeenCalledWith('Error during commit and push:', expect.any(Error));
    });
  });

  describe('readPipedInput', () => {
    const originalStdin = process.stdin;

    afterEach(() => {
      // Restore stdin
      Object.defineProperty(process, 'stdin', {
        value: originalStdin,
        writable: true,
      });
    });

    it('should return empty string when stdin is TTY', async () => {
      // Mock stdin as TTY
      Object.defineProperty(process, 'stdin', {
        value: {
          isTTY: true,
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from('ignored');
          },
        },
        writable: true,
      });

      const result = await readPipedInput();

      expect(result).toBe('');
    });

    it('should read and return piped input', async () => {
      const testInput = 'piped content here';

      // Mock stdin as non-TTY with async iterator
      Object.defineProperty(process, 'stdin', {
        value: {
          isTTY: false,
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from(testInput);
          },
        },
        writable: true,
      });

      const result = await readPipedInput();

      expect(result).toBe(testInput);
    });

    it('should concatenate multiple chunks', async () => {
      // Mock stdin with multiple chunks
      Object.defineProperty(process, 'stdin', {
        value: {
          isTTY: false,
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from('chunk1');
            yield Buffer.from('chunk2');
            yield Buffer.from('chunk3');
          },
        },
        writable: true,
      });

      const result = await readPipedInput();

      expect(result).toBe('chunk1chunk2chunk3');
    });

    it('should trim whitespace from result', async () => {
      Object.defineProperty(process, 'stdin', {
        value: {
          isTTY: false,
          [Symbol.asyncIterator]: async function* () {
            yield Buffer.from('  content with whitespace  \n');
          },
        },
        writable: true,
      });

      const result = await readPipedInput();

      expect(result).toBe('content with whitespace');
    });

    it('should handle empty piped input', async () => {
      Object.defineProperty(process, 'stdin', {
        value: {
          isTTY: false,
          [Symbol.asyncIterator]: async function* () {
            // No yields - empty input
          },
        },
        writable: true,
      });

      const result = await readPipedInput();

      expect(result).toBe('');
    });
  });
});
