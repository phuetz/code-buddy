import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createMCPCommand } from '../../src/commands/mcp.js';
import { MCP_MARKETPLACE_REGISTRY } from '../../src/mcp/marketplace-registry.js';
import { MCP_MARKETPLACE_REGISTRY as coworkRegistry } from '../../cowork/src/main/mcp/mcp-marketplace-registry.js';
import { getMCPManager } from '../../src/codebuddy/tools.js';
import { getSettingsManager } from '../../src/utils/settings-manager.js';
import { logger } from '../../src/utils/logger.js';
import { SettingsManager } from '../../src/utils/settings-manager.js';
import { loadMCPConfig } from '../../src/mcp/config.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const root = process.cwd();
const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
let project: string;
let home: string;
let answer: string;
let output: string[];

beforeEach(() => {
  project = makeTmpDir('mcp-catalog-');
  process.chdir(project);
  home = path.join(project, 'home');
  mkdirSync(home);
  // os.homedir() reads USERPROFILE on Windows, HOME elsewhere.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  // A CLI process builds the settings manager in its own project directory.
  (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
  vi.stubEnv('NOTION_TOKEN', 'test-only-sentinel');
  vi.stubEnv('BRAVE_API_KEY', 'brave-test-only-sentinel');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  answer = 'y';
  output = [];
  vi.spyOn(console, 'log').mockImplementation((message) => output.push(String(message)));
  vi.spyOn(logger, 'error').mockImplementation((message) => { output.push(String(message)); });
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  vi.spyOn(readline, 'createInterface').mockReturnValue({
    question: (_prompt: string, callback: (value: string) => void) => callback(answer),
    close: () => {},
    once: () => {},
  } as unknown as readline.Interface);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  process.chdir(root);
  vi.unstubAllEnvs();
  (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
  removeTestDir(project);
});

async function run(args: string[]) {
  await createMCPCommand().parseAsync(args, { from: 'user' });
}

function writeUserEntry(name: string) {
  const userDir = path.join(home, '.codebuddy');
  mkdirSync(userDir, { recursive: true });
  const userFile = path.join(userDir, 'mcp.json');
  writeFileSync(userFile, JSON.stringify({ mcpServers: { [name]: { enabled: true, transport: { type: 'stdio', command: 'node' } } } }));
  return userFile;
}

describe('MCP catalog', () => {
  it('shares unique entries with Cowork and lists them', async () => {
    expect(coworkRegistry).toBe(MCP_MARKETPLACE_REGISTRY);
    expect(MCP_MARKETPLACE_REGISTRY).toHaveLength(17);
    expect(new Set(MCP_MARKETPLACE_REGISTRY.map((entry) => entry.id)).size).toBe(MCP_MARKETPLACE_REGISTRY.length);
    await run(['catalog']);
    expect(output.join('\n')).toContain('notion —');
  });
  it('cancels with an error outside a terminal', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    await expect(run(['add', 'fetch'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('MCP server addition cancelled');
    expect(existsSync(path.join(project, '.codebuddy/mcp.json'))).toBe(false);
    await expect(run(['add', 'manual', '-c', '/usr/bin/true'])).rejects.toThrow('exit');
    expect(existsSync(path.join(project, '.codebuddy/settings.json'))).toBe(false);
  });
  it.each(['brave-search', 'playwright'])('rejects predefined %s outside a terminal without saving or launching', async (name) => {
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const addServer = vi.spyOn(getMCPManager(), 'addServer').mockResolvedValue();
    const save = vi.spyOn(getSettingsManager(), 'updateProjectSetting').mockImplementation(() => {});
    await expect(run(['add', name, '-e', 'FOO=bar'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('MCP server addition cancelled');
    expect(save).not.toHaveBeenCalled();
    expect(addServer).not.toHaveBeenCalled();
  });
  it('requires interactive confirmation before saving or launching a predefined server', async () => {
    const manager = getMCPManager();
    const addServer = vi.spyOn(manager, 'addServer').mockResolvedValue();
    vi.spyOn(manager, 'removeServer').mockResolvedValue();
    const save = vi.spyOn(getSettingsManager(), 'updateProjectSetting').mockImplementation(() => {});
    answer = 'n';
    await run(['add', 'playwright', '-e', 'FOO=bar']);
    expect(save).not.toHaveBeenCalled();
    expect(addServer).not.toHaveBeenCalled();
    expect(output.join('\n')).toContain('MCP server addition cancelled');
    answer = 'y';
    await run(['add', 'playwright', '-e', 'FOO=bar']);
    expect(save).toHaveBeenCalledTimes(1);
    expect(addServer).toHaveBeenCalledTimes(1);
  });
  it('removes a catalog entry', async () => {
    await run(['add', 'notion']);
    await run(['remove', 'notion']);
    const config = JSON.parse(readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8'));
    expect(config.mcpServers.notion).toBeUndefined();
  });
  it('rejects unknown names and respects refusal', async () => {
    await expect(run(['add', 'not-a-server'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('Unknown catalog server');
    answer = 'n';
    await run(['add', 'notion']);
    expect(existsSync(path.join(project, '.codebuddy/mcp.json'))).toBe(false);
  });
  it('adds without saving secrets, then rejects duplicates', async () => {
    const start = vi.spyOn(getMCPManager(), 'addServer');
    await run(['add', 'notion']);
    expect(output.join('\n')).toContain('NOTION_TOKEN');
    expect(start).not.toHaveBeenCalled();
    const configPath = path.join(project, '.codebuddy/mcp.json');
    const content = readFileSync(configPath, 'utf8');
    expect(content).not.toContain('test-only-sentinel');
    expect(JSON.parse(content).mcpServers.notion.transport.env.NOTION_TOKEN).toBe('${NOTION_TOKEN}');
    expect(JSON.parse(content).mcpServers.notion.transport.inheritEnv).toBe(false);
    await expect(run(['add', 'notion'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('already exists');
    expect(readFileSync(configPath, 'utf8')).toBe(content);
    expect(existsSync(path.join(home, '.codebuddy/mcp.json'))).toBe(false);
  });
  it('never persists a preset credential supplied with --env', async () => {
    await expect(run(['add', 'exa-search', '-e', 'EXA_API_KEY=test-only-secret'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('Set preset credentials in the environment');
    expect(existsSync(path.join(project, '.codebuddy/settings.json'))).toBe(false);
  });
  it('removes an added catalog entry from the file', async () => {
    await run(['add', 'notion']);
    await run(['remove', 'notion']);
    const content = JSON.parse(readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8'));
    expect(content.mcpServers.notion).toBeUndefined();
  });
  it('fails explicitly without a terminal before asking or writing', async () => {
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    await expect(run(['add', 'fetch'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('stdin is not a TTY');
    expect(existsSync(path.join(project, '.codebuddy/mcp.json'))).toBe(false);
    expect(readline.createInterface).not.toHaveBeenCalled();
  });
  it('keeps workspace paths portable', async () => {
    await run(['add', 'filesystem']);
    const config = JSON.parse(readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8'));
    expect(config.mcpServers.filesystem.transport.args.at(-1)).toBe('.');
  });

  it('does not reveal a shadowed user entry when removing a project entry', async () => {
    await run(['add', 'notion']);
    const projectFile = path.join(project, '.codebuddy/mcp.json');
    const before = readFileSync(projectFile, 'utf8');
    const userFile = writeUserEntry('notion');
    const userBefore = readFileSync(userFile, 'utf8');
    await expect(run(['remove', 'notion'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('defined in several files');
    expect(output.join('\n')).toContain('--scope all');
    expect(readFileSync(projectFile, 'utf8')).toBe(before);
    expect(readFileSync(userFile, 'utf8')).toBe(userBefore);
  });

  it('removes an entry that only the user mcp.json defines', async () => {
    const userFile = writeUserEntry('solo');
    await run(['remove', 'solo']);
    expect(JSON.parse(readFileSync(userFile, 'utf8')).mcpServers.solo).toBeUndefined();
    expect(output.join('\n')).toContain('Removed MCP server: solo');
    expect(loadMCPConfig({ includeDisabled: true }).servers.map((server) => server.name)).not.toContain('solo');
  });

  it('removes every definition with --scope all', async () => {
    await run(['add', 'notion']);
    const userFile = writeUserEntry('notion');
    await run(['remove', 'notion', '--scope', 'all']);
    expect(JSON.parse(readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8')).mcpServers.notion).toBeUndefined();
    expect(JSON.parse(readFileSync(userFile, 'utf8')).mcpServers.notion).toBeUndefined();
    expect(loadMCPConfig({ includeDisabled: true }).servers.map((server) => server.name)).not.toContain('notion');
  });

  it('says which definition takes over after a scoped removal', async () => {
    await run(['add', 'notion']);
    const userFile = writeUserEntry('notion');
    await run(['remove', 'notion', '--scope', 'project']);
    expect(JSON.parse(readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8')).mcpServers.notion).toBeUndefined();
    expect(output.join('\n')).toContain(`still configured in ${userFile}`);
    expect(output.join('\n')).not.toContain('Removed MCP server: notion');
    expect(loadMCPConfig({ includeDisabled: true }).servers.find((server) => server.name === 'notion')?.transport.command).toBe('node');
  });

  it('removes an entry from the project settings.json', async () => {
    mkdirSync(path.join(project, '.codebuddy'), { recursive: true });
    const settingsFile = path.join(project, '.codebuddy/settings.json');
    writeFileSync(settingsFile, JSON.stringify({ mcpServers: { reglages: { transport: { type: 'stdio', command: 'node' } } } }));
    await run(['remove', 'reglages']);
    expect(JSON.parse(readFileSync(settingsFile, 'utf8')).mcpServers).toEqual({});
  });

  it('reports an unknown name without writing anything', async () => {
    await expect(run(['remove', 'absent'])).rejects.toThrow('exit');
    expect(output.join('\n')).toContain('MCP server not found: absent');
    expect(existsSync(path.join(project, '.codebuddy'))).toBe(false);
  });

  it('uses the catalog entry, without the secret value, for a name that is also a preset', async () => {
    const start = vi.spyOn(getMCPManager(), 'addServer');
    await run(['add', 'brave-search']);
    const content = readFileSync(path.join(project, '.codebuddy/mcp.json'), 'utf8');
    expect(content).not.toContain('brave-test-only-sentinel');
    expect(JSON.parse(content).mcpServers['brave-search'].transport.env.BRAVE_API_KEY).toBe('${BRAVE_API_KEY}');
    expect(existsSync(path.join(project, '.codebuddy/settings.json'))).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

});
