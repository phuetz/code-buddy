/**
 * Tests for MCP Command
 *
 * Comprehensive tests covering:
 * - MCP server add command
 * - MCP server remove command
 * - MCP server list command
 * - MCP server test command
 * - Transport type handling
 * - Error handling
 */

import { Command } from 'commander';

// Mock dependencies before importing module under test
jest.mock('../../src/mcp/config.js', () => ({
  addMCPServer: jest.fn(),
  removeMCPServer: jest.fn(),
  loadMCPConfig: jest.fn(),
  setMCPServerEnabled: jest.fn(),
  PREDEFINED_SERVERS: {},
}));

jest.mock('../../src/codebuddy/tools.js', () => ({
  getMCPManager: jest.fn(),
}));

jest.mock('../../src/mcp/profiles.js', () => ({
  loadMCPProfiles: jest.fn(),
  removeMCPProfile: jest.fn(),
  setActiveMCPProfile: jest.fn(),
  upsertMCPProfile: jest.fn(),
}));

jest.mock('../../src/mcp/mcp-server.js', () => ({
  CodeBuddyMCPServer: jest.fn().mockImplementation(function() {
    return {
      getExposureSummary: jest.fn().mockReturnValue({
        exposed: 2,
        mode: 'read-write',
        patterns: ['search*'],
      }),
      getExposedToolNames: jest.fn().mockReturnValue(['search', 'search_files']),
      start: jest.fn().mockResolvedValue(undefined),
    };
  }),
}));

jest.mock('chalk', () => {
  const impl = {
  green: jest.fn((s: string) => s),
  red: jest.fn((s: string) => s),
  blue: jest.fn((s: string) => s),
  yellow: jest.fn((s: string) => s),
  bold: jest.fn((s: string) => s),
};
  return { ...impl, default: impl };
});

jest.mock('../../src/utils/logger.js', () => ({
  logger: {
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
  },
}));

// Mock readline to auto-confirm security prompts
jest.mock('readline', () => {
  const mod = {
    createInterface: () => ({
      question: (_prompt: string, cb: (answer: string) => void) => cb('y'),
      close: jest.fn(),
      // readline.Interface is an EventEmitter; confirmPrompt listens for 'close' (EOF = refusal).
      once: jest.fn(),
    }),
  };
  return { ...mod, default: mod };
});

import { createMCPCommand, stdioAddConfirmMode } from '../../src/commands/mcp';
import * as mcpConfig from '../../src/mcp/config';
import * as tools from '../../src/codebuddy/tools';
import * as mcpProfiles from '../../src/mcp/profiles';
import { CodeBuddyMCPServer } from '../../src/mcp/mcp-server.js';
import { logger } from '../../src/utils/logger.js';

const mockAddMCPServer = mcpConfig.addMCPServer as jest.Mock;
const mockRemoveMCPServer = mcpConfig.removeMCPServer as jest.Mock;
const mockLoadMCPConfig = mcpConfig.loadMCPConfig as jest.Mock;
const mockSetMCPServerEnabled = mcpConfig.setMCPServerEnabled as jest.Mock;
const mockGetMCPManager = tools.getMCPManager as jest.Mock;
const loggerErrorSpy = logger.error as jest.Mock;
const mockLoadMCPProfiles = mcpProfiles.loadMCPProfiles as jest.Mock;
const mockRemoveMCPProfile = mcpProfiles.removeMCPProfile as jest.Mock;
const mockSetActiveMCPProfile = mcpProfiles.setActiveMCPProfile as jest.Mock;
const mockUpsertMCPProfile = mcpProfiles.upsertMCPProfile as jest.Mock;
const mockCodeBuddyMCPServer = CodeBuddyMCPServer as jest.Mock;

describe('MCP Command', () => {
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  let command: Command;
  let mockManager: {
    addServer: jest.Mock;
    removeServer: jest.Mock;
    getTools: jest.Mock;
    getServers: jest.Mock;
    getTransportType: jest.Mock;
  };
  let consoleSpy: jest.SpyInstance;
  let consoleErrorSpy: jest.SpyInstance;
  let processExitSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

    mockManager = {
      addServer: jest.fn().mockResolvedValue(undefined),
      removeServer: jest.fn().mockResolvedValue(undefined),
      getTools: jest.fn().mockReturnValue([]),
      getServers: jest.fn().mockReturnValue([]),
      getTransportType: jest.fn().mockReturnValue('stdio'),
    };
    mockGetMCPManager.mockReturnValue(mockManager);
    mockLoadMCPConfig.mockReturnValue({ servers: [] });
    mockRemoveMCPServer.mockReturnValue({
      removed: [{ source: 'project-settings', path: '/project/.codebuddy/settings.json' }],
      remaining: [],
    });
    mockSetMCPServerEnabled.mockReturnValue({ updated: true, source: 'project-settings' });
    mockLoadMCPProfiles.mockReturnValue({ version: 1, activeProfile: null, profiles: {} });
    mockRemoveMCPProfile.mockReturnValue(true);
    mockUpsertMCPProfile.mockImplementation((name: string, servers: string[], description?: string) => ({
      name,
      servers,
      description,
      createdAt: '2026-07-11T00:00:00.000Z',
      updatedAt: '2026-07-11T00:00:00.000Z',
    }));

    command = createMCPCommand();

    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
    processExitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error(`process.exit called`);
    }) as () => never);
  });

  afterEach(() => {
    if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    processExitSpy.mockRestore();
  });

  describe('createMCPCommand', () => {
    test('should create command with name "mcp"', () => {
      expect(command.name()).toBe('mcp');
    });

    test('should have description', () => {
      expect(command.description()).toContain('MCP');
    });

    test('should have subcommands', () => {
      const subcommands = command.commands.map(cmd => cmd.name());
      expect(subcommands).toContain('add');
      expect(subcommands).toContain('add-json');
      expect(subcommands).toContain('remove');
      expect(subcommands).toContain('list');
      expect(subcommands).toContain('test');
      expect(subcommands).toContain('audit');
      expect(subcommands).toContain('enable');
      expect(subcommands).toContain('disable');
      expect(subcommands).toContain('profile');
      expect(subcommands).toContain('serve');
    });
  });

  describe('serve subcommand', () => {
    test('starts the stdio server with explicit exposure options', async () => {
      const serveCmd = command.commands.find(c => c.name() === 'serve');

      await serveCmd?.parseAsync([
        'node',
        'test',
        '--allow-write',
        '--tools',
        'search*',
      ]);

      expect(mockCodeBuddyMCPServer).toHaveBeenCalledWith({
        allowWrite: true,
        tools: 'search*',
      });
      const instance = mockCodeBuddyMCPServer.mock.results[0]?.value as {
        start: jest.Mock;
      };
      expect(instance.start).toHaveBeenCalledOnce();
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('2 tools (read-write)'),
        expect.objectContaining({ tools: ['search', 'search_files'] }),
      );
    });
  });

  describe('enable and disable subcommands', () => {
    test('enables a configured server', async () => {
      const enableCmd = command.commands.find(c => c.name() === 'enable');
      await enableCmd?.parseAsync(['node', 'test', 'pubcommander']);

      expect(mockSetMCPServerEnabled).toHaveBeenCalledWith('pubcommander', true);
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Enabled MCP server'));
    });

    test('disables and disconnects a live server', async () => {
      mockManager.getServers.mockReturnValue(['pubcommander']);
      const disableCmd = command.commands.find(c => c.name() === 'disable');
      await disableCmd?.parseAsync(['node', 'test', 'pubcommander']);

      expect(mockSetMCPServerEnabled).toHaveBeenCalledWith('pubcommander', false);
      expect(mockManager.removeServer).toHaveBeenCalledWith('pubcommander');
    });
  });

  describe('profile subcommand', () => {
    test('creates a profile only from known servers', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          { name: 'pubcommander', transport: { type: 'stdio', command: 'node' } },
          { name: 'filesystem', transport: { type: 'stdio', command: 'node' } },
        ],
      });
      const profileCmd = command.commands.find(c => c.name() === 'profile');

      await profileCmd?.parseAsync([
        'node', 'test', 'create', 'edition', 'pubcommander', 'filesystem',
        '--description', 'Editorial work',
      ]);

      expect(mockUpsertMCPProfile).toHaveBeenCalledWith(
        'edition',
        ['pubcommander', 'filesystem'],
        'Editorial work',
      );
    });

    test('activates exactly the servers selected by the profile', async () => {
      mockLoadMCPProfiles.mockReturnValue({
        version: 1,
        activeProfile: null,
        profiles: {
          edition: {
            name: 'edition',
            servers: ['pubcommander'],
            createdAt: '2026-07-11T00:00:00.000Z',
            updatedAt: '2026-07-11T00:00:00.000Z',
          },
        },
      });
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          { name: 'pubcommander', enabled: false, transport: { type: 'stdio', command: 'node' } },
          { name: 'filesystem', enabled: true, transport: { type: 'stdio', command: 'node' } },
        ],
      });
      mockManager.getServers.mockReturnValue(['filesystem']);
      const profileCmd = command.commands.find(c => c.name() === 'profile');

      await profileCmd?.parseAsync(['node', 'test', 'use', 'edition']);

      expect(mockSetMCPServerEnabled).toHaveBeenCalledWith('pubcommander', true);
      expect(mockSetMCPServerEnabled).toHaveBeenCalledWith('filesystem', false);
      expect(mockManager.removeServer).toHaveBeenCalledWith('filesystem');
      expect(mockSetActiveMCPProfile).toHaveBeenCalledWith('edition');
    });
  });

  describe('audit subcommand', () => {
    test('reports per-tool and total prompt footprint', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [{
          name: 'pubcommander',
          enabled: true,
          transport: { type: 'stdio', command: 'node' },
        }],
      });
      mockManager.getTools.mockReturnValue([{
        serverName: 'pubcommander',
        name: 'mcp__pubcommander__list_posts',
        description: 'List posts',
        inputSchema: { type: 'object', properties: {} },
      }]);
      mockManager.getServers
        .mockReturnValueOnce([])
        .mockReturnValueOnce(['pubcommander']);

      const auditCmd = command.commands.find(c => c.name() === 'audit');
      await auditCmd?.parseAsync(['node', 'test', 'pubcommander']);

      expect(mockManager.addServer).toHaveBeenCalled();
      expect(mockManager.removeServer).toHaveBeenCalledWith('pubcommander');
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Full catalog:'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Total full catalogs:'));
    });

    test('emits JSON for automation', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [{ name: 'empty', enabled: true, transport: { type: 'stdio', command: 'node' } }],
      });
      mockManager.getServers.mockReturnValue(['empty']);

      const auditCmd = command.commands.find(c => c.name() === 'audit');
      await auditCmd?.parseAsync(['node', 'test', 'empty', '--json']);

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('"estimatedTokens": 0'));
    });
  });

  describe('add subcommand', () => {
    test('should have correct options', () => {
      const addCmd = command.commands.find(c => c.name() === 'add');
      const optionNames = addCmd?.options.map(o => o.long) || [];

      expect(optionNames).toContain('--transport');
      expect(optionNames).toContain('--command');
      expect(optionNames).toContain('--args');
      expect(optionNames).toContain('--url');
      expect(optionNames).toContain('--headers');
      expect(optionNames).toContain('--env');
    });

    test('should add stdio server with command', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync(['node', 'test', 'test-server', '-c', 'npx', '-a', 'server']);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'test-server',
          transport: expect.objectContaining({
            type: 'stdio',
            command: 'npx',
          }),
        })
      );
      expect(mockManager.addServer).toHaveBeenCalled();
    });

    test('should error when stdio transport lacks command', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await expect(
        addCmd?.parseAsync(['node', 'test', 'test-server', '-t', 'stdio'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('--command is required')
      );
    });

    test('should add http server with url', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync([
        'node', 'test', 'http-server',
        '-t', 'http',
        '-u', 'http://localhost:3000'
      ]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'http-server',
          transport: expect.objectContaining({
            type: 'http',
            url: 'http://localhost:3000',
          }),
        })
      );
    });

    test('should add sse server with url', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync([
        'node', 'test', 'sse-server',
        '-t', 'sse',
        '-u', 'http://localhost:3000/events'
      ]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'sse-server',
          transport: expect.objectContaining({
            type: 'sse',
            url: 'http://localhost:3000/events',
          }),
        })
      );
    });

    test('should error when http transport lacks url', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await expect(
        addCmd?.parseAsync(['node', 'test', 'http-server', '-t', 'http'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('--url is required')
      );
    });

    test('should error on invalid transport type', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await expect(
        addCmd?.parseAsync(['node', 'test', 'bad-server', '-t', 'invalid'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Transport type must be')
      );
    });

    test('should parse environment variables', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync([
        'node', 'test', 'env-server',
        '-c', 'server',
        '-e', 'KEY=value',
        '-e', 'DEBUG=true'
      ]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: expect.objectContaining({
            env: { KEY: 'value', DEBUG: 'true' },
          }),
        })
      );
    });

    test('should parse headers', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync([
        'node', 'test', 'header-server',
        '-t', 'http',
        '-u', 'http://localhost:3000',
        '-h', 'Authorization=Bearer token'
      ]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: expect.objectContaining({
            headers: { Authorization: 'Bearer token' },
          }),
        })
      );
    });

    test('should handle connection error gracefully', async () => {
      mockManager.addServer.mockRejectedValue(new Error('Connection failed'));

      const addCmd = command.commands.find(c => c.name() === 'add');

      await expect(
        addCmd?.parseAsync(['node', 'test', 'fail-server', '-c', 'bad-cmd'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error adding MCP server')
      );
    });

    test('should show tool count after successful connection', async () => {
      mockManager.getTools.mockReturnValue([
        { serverName: 'tool-server', name: 'tool1' },
        { serverName: 'tool-server', name: 'tool2' },
      ]);

      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync(['node', 'test', 'tool-server', '-c', 'cmd']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Available tools: 2')
      );
      expect(mockManager.removeServer).toHaveBeenCalledWith('tool-server');
    });
  });

  describe('add-json subcommand', () => {
    test('should add server from valid JSON', async () => {
      const jsonConfig = JSON.stringify({
        command: 'npx',
        args: ['-y', '@example/mcp'],
        env: { NODE_ENV: 'test' },
      });

      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');

      await addJsonCmd?.parseAsync(['node', 'test', 'json-server', jsonConfig, '--yes']);

      expect(mockManager.removeServer).toHaveBeenCalledWith('json-server');
      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'json-server',
          transport: expect.objectContaining({
            command: 'npx',
            args: ['-y', '@example/mcp'],
          }),
        })
      );
    });

    test('should error on invalid JSON', async () => {
      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');

      await expect(
        addJsonCmd?.parseAsync(['node', 'test', 'bad-json', '{invalid json}'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid JSON')
      );
    });

    test('stdioAddConfirmMode skips with --yes, prompts on TTY, aborts without TTY', () => {
      expect(stdioAddConfirmMode(true, false)).toBe('skip');
      expect(stdioAddConfirmMode(true, true)).toBe('skip');
      expect(stdioAddConfirmMode(false, true)).toBe('prompt');
      expect(stdioAddConfirmMode(false, false)).toBe('abort');
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      expect(stdioAddConfirmMode(false, undefined)).toBe('abort');
    });

    test('should refuse stdio add-json without --yes when stdin is not a TTY', async () => {
      const jsonConfig = JSON.stringify({
        command: 'npx',
        args: ['-y', '@example/mcp'],
      });
      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');
      const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

      await expect(
        addJsonCmd?.parseAsync(['node', 'test', 'no-tty-server', jsonConfig]),
      ).rejects.toThrow(/process\.exit called/);

      expect(mockAddMCPServer).not.toHaveBeenCalled();
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('stdin is not a TTY'),
      );
      expect(processExitSpy).toHaveBeenCalledWith(1);
      expect(mockManager.removeServer).not.toHaveBeenCalled();
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    test('should add stdio server with --yes when stdin is not a TTY', async () => {
      const jsonConfig = JSON.stringify({
        command: 'npx',
        args: ['-y', '@example/mcp'],
      });
      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');
      const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

      await addJsonCmd?.parseAsync(['node', 'test', 'yes-server', jsonConfig, '-y']);

      expect(mockManager.removeServer).toHaveBeenCalledWith('yes-server');
      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'yes-server',
          transport: expect.objectContaining({ command: 'npx' }),
        }),
      );
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    test('should prompt on TTY without --yes (interactive path unchanged)', async () => {
      const jsonConfig = JSON.stringify({
        command: 'npx',
        args: ['-y', '@example/mcp'],
      });
      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');
      const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });

      await addJsonCmd?.parseAsync(['node', 'test', 'tty-server', jsonConfig]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'tty-server' }),
      );
      expect(mockManager.removeServer).toHaveBeenCalledWith('tty-server');
      if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });

    test('should handle transport type in JSON', async () => {
      const jsonConfig = JSON.stringify({
        transport: 'http',
        url: 'http://localhost:3000',
      });

      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');

      await addJsonCmd?.parseAsync(['node', 'test', 'http-json', jsonConfig]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: expect.objectContaining({
            type: 'http',
          }),
        })
      );
    });

    test('should handle transport object in JSON', async () => {
      const jsonConfig = JSON.stringify({
        transport: {
          type: 'sse',
          url: 'http://localhost:3000/sse',
        },
      });

      const addJsonCmd = command.commands.find(c => c.name() === 'add-json');

      await addJsonCmd?.parseAsync(['node', 'test', 'sse-json', jsonConfig]);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: expect.objectContaining({
            type: 'sse',
          }),
        })
      );
    });
  });

  describe('remove subcommand', () => {
    test('should remove server', async () => {
      const removeCmd = command.commands.find(c => c.name() === 'remove');

      await removeCmd?.parseAsync(['node', 'test', 'server-to-remove']);

      expect(mockManager.removeServer).toHaveBeenCalledWith('server-to-remove');
      expect(mockRemoveMCPServer).toHaveBeenCalledWith('server-to-remove');
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Removed MCP server')
      );
    });

    test('should handle removal error', async () => {
      mockManager.removeServer.mockRejectedValue(new Error('Not found'));

      const removeCmd = command.commands.find(c => c.name() === 'remove');

      await expect(
        removeCmd?.parseAsync(['node', 'test', 'missing-server'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error removing MCP server')
      );
    });

    test('keeps the server when another file still defines it', async () => {
      mockRemoveMCPServer.mockReturnValue({
        removed: [{ source: 'project-mcp', path: '/project/.codebuddy/mcp.json' }],
        remaining: [{ source: 'user-mcp', path: '/home/user/.codebuddy/mcp.json' }],
      });
      const removeCmd = command.commands.find(c => c.name() === 'remove');

      await removeCmd?.parseAsync(['node', 'test', 'dup', '--scope', 'project']);

      expect(mockRemoveMCPServer).toHaveBeenCalledWith('dup', 'project');
      expect(mockManager.removeServer).not.toHaveBeenCalled();
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('still configured in /home/user/.codebuddy/mcp.json'));
      expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('Removed MCP server'));
    });
  });

  describe('list subcommand', () => {
    test('should show message when no servers configured', async () => {
      mockLoadMCPConfig.mockReturnValue({ servers: [] });

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('No MCP servers configured')
      );
    });

    test('should list configured servers', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          {
            name: 'server1',
            transport: { type: 'stdio', command: 'npx', args: ['@example/mcp'] },
          },
          {
            name: 'server2',
            transport: { type: 'http', url: 'http://localhost:3000' },
          },
        ],
      });
      mockManager.getServers.mockReturnValue(['server1']);

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Configured MCP servers')
      );
    });

    test('should show connection status', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [{ name: 'test-server', transport: { type: 'stdio', command: 'cmd' } }],
      });
      mockManager.getServers.mockReturnValue(['test-server']);
      mockManager.getTools.mockReturnValue([
        { serverName: 'test-server', name: 'tool1', description: 'A tool' },
      ]);

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Connected')
      );
    });

    test('should show disconnected status', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [{ name: 'offline-server', transport: { type: 'stdio', command: 'cmd' } }],
      });
      mockManager.getServers.mockReturnValue([]);

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Disconnected')
      );
    });

    test('should show transport info for stdio servers', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          {
            name: 'stdio-server',
            transport: { type: 'stdio', command: 'npx', args: ['-y', 'server'] },
          },
        ],
      });

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Command:')
      );
    });

    test('should show URL for http servers', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          {
            name: 'http-server',
            transport: { type: 'http', url: 'http://localhost:3000' },
          },
        ],
      });

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('URL:')
      );
    });

    test('should show tool count for connected servers', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [{ name: 'tool-server', transport: { type: 'stdio', command: 'cmd' } }],
      });
      mockManager.getServers.mockReturnValue(['tool-server']);
      mockManager.getTools.mockReturnValue([
        { serverName: 'tool-server', name: 'mcp__tool-server__read', description: 'Read', inputSchema: { type: 'object' } },
        { serverName: 'tool-server', name: 'mcp__tool-server__write', description: 'Write', inputSchema: { type: 'object' } },
      ]);

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Tools: 2')
      );
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Prompt footprint:')
      );
    });

    test('should handle legacy server config format', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          {
            name: 'legacy-server',
            command: 'npx',
            args: ['legacy-cmd'],
          },
        ],
      });

      const listCmd = command.commands.find(c => c.name() === 'list');
      await listCmd?.parseAsync(['node', 'test']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Command:')
      );
    });
  });

  describe('test subcommand', () => {
    test('should test connection to server', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          { name: 'test-server', transport: { type: 'stdio', command: 'cmd' } },
        ],
      });
      mockManager.getTools.mockReturnValue([
        { serverName: 'test-server', name: 'tool1' },
      ]);

      const testCmd = command.commands.find(c => c.name() === 'test');
      await testCmd?.parseAsync(['node', 'test', 'test-server']);

      expect(mockManager.addServer).toHaveBeenCalled();
      expect(mockManager.removeServer).toHaveBeenCalledWith('test-server');
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Successfully connected')
      );
    });

    test('should error when server not found in config', async () => {
      mockLoadMCPConfig.mockReturnValue({ servers: [] });

      const testCmd = command.commands.find(c => c.name() === 'test');

      await expect(
        testCmd?.parseAsync(['node', 'test', 'nonexistent'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('not found')
      );
    });

    test('should show tool list on successful connection', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          { name: 'test-server', transport: { type: 'stdio', command: 'cmd' } },
        ],
      });
      mockManager.getTools.mockReturnValue([
        { serverName: 'test-server', name: 'mcp__test-server__read_file', description: 'Read file', inputSchema: { type: 'object' } },
        { serverName: 'test-server', name: 'mcp__test-server__write_file', description: 'Write file', inputSchema: { type: 'object' } },
      ]);

      const testCmd = command.commands.find(c => c.name() === 'test');
      await testCmd?.parseAsync(['node', 'test', 'test-server']);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Tools:')
      );
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Prompt footprint:')
      );
    });

    test('should handle connection failure', async () => {
      mockLoadMCPConfig.mockReturnValue({
        servers: [
          { name: 'fail-server', transport: { type: 'stdio', command: 'bad-cmd' } },
        ],
      });
      mockManager.addServer.mockRejectedValue(new Error('Connection refused'));

      const testCmd = command.commands.find(c => c.name() === 'test');

      await expect(
        testCmd?.parseAsync(['node', 'test', 'fail-server'])
      ).rejects.toThrow();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to connect')
      );
    });
  });

  describe('Predefined servers', () => {
    // A preset outside the catalog: a bare catalog name (filesystem, brave-search…) takes the
    // catalog path instead, which writes ${VAR} placeholders and never the secret value.
    beforeEach(() => {
      mcpConfig.PREDEFINED_SERVERS.icm = {
        name: 'icm',
        transport: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'icm-test-preset'],
        },
      };
    });

    afterEach(() => {
      delete mcpConfig.PREDEFINED_SERVERS.icm;
    });

    test('should use predefined server config', async () => {
      const addCmd = command.commands.find(c => c.name() === 'add');

      await addCmd?.parseAsync(['node', 'test', 'icm']);

      expect(mockAddMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'icm',
          transport: expect.objectContaining({
            type: 'stdio',
            command: 'npx',
          }),
        })
      );
    });

    test('saves a preset key by name, never the value read from the environment', async () => {
      // Presets capture process.env at module load (exa-search: EXA_API_KEY).
      vi.stubEnv('ICM_TEST_KEY', 'preset-test-only-sentinel');
      mcpConfig.PREDEFINED_SERVERS.icm.transport.env = { ICM_TEST_KEY: 'preset-test-only-sentinel' };
      const addCmd = command.commands.find(c => c.name() === 'add');

      try {
        await addCmd?.parseAsync(['node', 'test', 'icm']);
      } finally {
        vi.unstubAllEnvs();
      }

      const saved = mockAddMCPServer.mock.calls[0]?.[0];
      expect(saved.transport.env).toEqual({ ICM_TEST_KEY: '${ICM_TEST_KEY}' });
      expect(JSON.stringify(saved)).not.toContain('preset-test-only-sentinel');
    });

    test('rejects a preset credential given explicitly with --env', async () => {
      mcpConfig.PREDEFINED_SERVERS.icm.transport.env = { ICM_TEST_KEY: '' };
      const addCmd = command.commands.find(c => c.name() === 'add');

      await expect(addCmd?.parseAsync(['node', 'test', 'icm', '-e', 'ICM_TEST_KEY=typed-value'])).rejects.toThrow('process.exit called');
      expect(mockAddMCPServer).not.toHaveBeenCalled();
    });
  });
});
