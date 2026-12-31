import { previewText } from '../security/project-file.js';
import fs from 'node:fs';
import path from 'node:path';
import { MCP_MARKETPLACE_REGISTRY, getRegistryById } from '../mcp/marketplace-registry.js';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { registerMCPImportCommand } from './mcp-import.js';
import { registerMCPInvocationCommands } from './mcp-invoke.js';
import { Command, Option } from 'commander';
import {
  addMCPServer,
  removeMCPServer,
  loadMCPConfig,
  PREDEFINED_SERVERS,
  setMCPServerEnabled,
  type MCPServerLocation,
  type MCPServerRemoveScope,
} from '../mcp/config.js';
import { getMCPManager } from '../codebuddy/tools.js';
import { MCPServerConfig } from '../mcp/client.js';
import { getErrorMessage } from '../types/index.js';
import chalk from 'chalk';
import { logger } from "../utils/logger.js";
import readline from 'readline';
import { measureMCPPromptFootprint } from '../mcp/prompt-footprint.js';
import {
  loadMCPProfiles,
  removeMCPProfile,
  setActiveMCPProfile,
  upsertMCPProfile,
} from '../mcp/profiles.js';

function printPromptFootprint(tools: ReturnType<ReturnType<typeof getMCPManager>['getTools']>): void {
  const footprint = measureMCPPromptFootprint(tools);
  console.log(
    `  Prompt footprint: ~${footprint.estimatedTokens.toLocaleString()} tokens ` +
    `(${footprint.characters.toLocaleString()} chars, exact catalog before RAG selection)`,
  );
}

function buildPromptFootprintReport(
  serverName: string,
  enabled: boolean,
  tools: ReturnType<ReturnType<typeof getMCPManager>['getTools']>,
) {
  const footprint = measureMCPPromptFootprint(tools);
  return {
    server: serverName,
    enabled,
    toolCount: footprint.toolCount,
    characters: footprint.characters,
    bytes: footprint.bytes,
    estimatedTokens: footprint.estimatedTokens,
    heaviestTools: [...footprint.tools]
      .sort((left, right) => right.estimatedTokens - left.estimatedTokens)
      .slice(0, 5),
  };
}

export function confirmPrompt(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.once('close', () => resolve(false));
    rl.question(prompt, (answer) => {
      resolve(answer.trim().toLowerCase() === 'y');
      rl.close();
    });
  });
}

/**
 * How to confirm a stdio MCP add. `--yes` skips the prompt.
 * Without a TTY and without `--yes`, abort instead of hanging on readline.
 */
export function stdioAddConfirmMode(
  yes: boolean,
  stdinIsTTY: boolean | undefined = process.stdin.isTTY,
): 'skip' | 'prompt' | 'abort' {
  if (yes) return 'skip';
  if (stdinIsTTY) return 'prompt';
  return 'abort';
}

/**
 * `mcp test` / add / add-json only probe the server then persist config.
 * Tear down the live client so a stdio child cannot keep the CLI event loop open.
 * Same path as `buddy mcp test` (removeServer → transport.disconnect → reap PID).
 */
export async function releaseMcpProbe(
  manager: { removeServer(name: string): Promise<void> },
  name: string,
): Promise<void> {
  try {
    await manager.removeServer(name);
  } catch {
    // Probe teardown must not mask the add/test result.
  }
}

export interface MCPServeOptions {
  allowWrite?: boolean;
  tools?: string;
}

/** Start the distribution-facing stdio server. Logs stay on stderr via logger. */
export async function serveMCP(options: MCPServeOptions = {}): Promise<void> {
  const { CodeBuddyMCPServer } = await import('../mcp/mcp-server.js');
  const server = new CodeBuddyMCPServer({
    ...(options.allowWrite ? { allowWrite: true } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
  });
  const summary = server.getExposureSummary();
  await server.start();
  logger.info(
    `MCP stdio server exposing ${summary.exposed} tools (${summary.mode})`,
    {
      tools: server.getExposedToolNames(),
      ...(summary.patterns.length > 0 ? { filter: summary.patterns } : {}),
    },
  );
}

export function createMCPCommand(): Command {
  const mcpCommand = new Command('mcp');
  mcpCommand.description('Manage MCP servers or expose Code Buddy over MCP');
  registerMCPImportCommand(mcpCommand);

  mcpCommand
    .command('serve')
    .description('Expose Code Buddy tools as an MCP server over stdio')
    .option(
      '--allow-write',
      'Expose write, shell, and execution tools (also CODEBUDDY_MCP_ALLOW_WRITE=1). In MCP, a tool that is not read-only runs only if it is on the explicit allowlist in src/mcp/mcp-write-allowlist.ts (create_file, str_replace_editor, edit_file, multi_edit, apply_patch, bash, archive, deploy, document, generate_document, markdown_convert, meeting_notes, figma_import, scaffold_app, object_detect, video, video_stitch, video_flow_handoff, image_edit, text_to_speech), each with its destination keys confined to the workspace. Any other string argument that is an absolute path, or a path with a separator resolving outside the workspace, is refused too. Other write tools, including computer_control (notepad and Excel saves), are refused by default. Shell runs in the workspace sandbox; if no sandbox is available, MCP refuses the unconfined escalation even when CODEBUDDY_AUTO_CONFIRM=true. Agent tools receive that same write context. desktop_screenshot confines output_path. memory_save and ckg_ingest are not on the allowlist; they write the profile and do not take a destination path. The interactive agent and headless mode are unchanged.',
    )
    .option(
      '--tools <glob>',
      'Restrict exposed tool names with a glob or comma-separated globs (also CODEBUDDY_MCP_TOOLS)',
    )
    .action(async (options: MCPServeOptions) => {
      try {
        await serveMCP(options);
      } catch (error) {
        logger.error(
          'Failed to start MCP server',
          error instanceof Error ? error : new Error(String(error)),
        );
        process.exit(1);
      }
    });

  for (const action of ['enable', 'disable'] as const) {
    mcpCommand
      .command(`${action} <name>`)
      .description(`${action === 'enable' ? 'Enable' : 'Disable'} a configured MCP server`)
      .action(async (name: string) => {
        const enabled = action === 'enable';
        const result = setMCPServerEnabled(name, enabled);
        if (!result.updated) {
          logger.error(chalk.red(`MCP server ${name} not found in any configuration source`));
          process.exit(1);
        }
        if (!enabled) {
          const manager = getMCPManager();
          if (manager.getServers().includes(name)) await manager.removeServer(name);
        }
        console.log(chalk.green(`✓ ${enabled ? 'Enabled' : 'Disabled'} MCP server: ${name}`));
        console.log(`  Source: ${result.path ?? result.source}`);
      });
  }

  const profileCommand = mcpCommand
    .command('profile')
    .description('Manage mission-specific MCP server sets');

  profileCommand
    .command('list')
    .description('List MCP profiles')
    .option('--json', 'Output machine-readable JSON')
    .action((options: { json?: boolean }) => {
      const config = loadMCPProfiles();
      if (options.json) {
        console.log(JSON.stringify(config, null, 2));
        return;
      }
      const profiles = Object.values(config.profiles);
      if (profiles.length === 0) {
        console.log(chalk.yellow('No MCP profiles configured'));
        return;
      }
      console.log(chalk.bold('MCP profiles:'));
      for (const profile of profiles) {
        const active = config.activeProfile === profile.name ? chalk.green(' (active)') : '';
        console.log(`  ${chalk.bold(profile.name)}${active}: ${profile.servers.join(', ')}`);
        if (profile.description) console.log(`    ${profile.description}`);
      }
    });

  profileCommand
    .command('create <name> <servers...>')
    .description('Create or replace a profile from configured server names')
    .option('-d, --description <text>', 'Profile description')
    .action((name: string, servers: string[], options: { description?: string }) => {
      const available = new Set(loadMCPConfig({ includeDisabled: true }).servers.map(server => server.name));
      const unknown = servers.filter(server => !available.has(server));
      if (unknown.length > 0) {
        logger.error(chalk.red(`Unknown MCP server(s): ${unknown.join(', ')}`));
        process.exit(1);
      }
      const profile = upsertMCPProfile(name, servers, options.description);
      console.log(chalk.green(`✓ Saved MCP profile: ${profile.name}`));
      console.log(`  Servers: ${profile.servers.join(', ')}`);
    });

  profileCommand
    .command('use <name>')
    .description('Activate exactly the servers in a profile')
    .action(async (name: string) => {
      const profiles = loadMCPProfiles();
      const profile = profiles.profiles[name];
      if (!profile) {
        logger.error(chalk.red(`Unknown MCP profile: ${name}`));
        process.exit(1);
      }

      const inventory = loadMCPConfig({ includeDisabled: true }).servers;
      const available = new Set(inventory.map(server => server.name));
      const missing = profile.servers.filter(server => !available.has(server));
      if (missing.length > 0) {
        logger.error(chalk.red(`Profile references missing server(s): ${missing.join(', ')}`));
        process.exit(1);
      }

      const desired = new Set(profile.servers);
      for (const server of inventory) {
        const shouldEnable = desired.has(server.name);
        if ((server.enabled !== false) === shouldEnable) continue;
        const result = setMCPServerEnabled(server.name, shouldEnable);
        if (!result.updated) throw new Error(`Could not update MCP server: ${server.name}`);
      }

      const manager = getMCPManager();
      for (const connected of manager.getServers()) {
        if (!desired.has(connected)) await manager.removeServer(connected);
      }
      setActiveMCPProfile(name);
      console.log(chalk.green(`✓ Activated MCP profile: ${name}`));
      console.log(`  Enabled: ${profile.servers.join(', ')}`);
    });

  profileCommand
    .command('delete <name>')
    .description('Delete a profile without deleting its servers')
    .action((name: string) => {
      if (!removeMCPProfile(name)) {
        logger.error(chalk.red(`Unknown MCP profile: ${name}`));
        process.exit(1);
      }
      console.log(chalk.green(`✓ Deleted MCP profile: ${name}`));
    });

  mcpCommand
    .command('catalog')
    .description('List the bundled MCP server catalog')
    .action(() => {
      for (const entry of MCP_MARKETPLACE_REGISTRY) {
        console.log(`${entry.id} — ${entry.description}`);
      }
    });

  // Add server command
  mcpCommand
    .command('add <name>')
    .description('Add an MCP server')
    .option('-t, --transport <type>', 'Transport type (stdio, http, sse, streamable_http)', 'stdio')
    .option('-c, --command <command>', 'Command to run the server (for stdio transport)')
    .option('-a, --args [args...]', 'Arguments for the server command (for stdio transport)', [])
    .option('-u, --url <url>', 'URL for HTTP/SSE transport')
    .option('-h, --headers [headers...]', 'HTTP headers (key=value format)', [])
    .option('-e, --env [env...]', 'Environment variables (key=value format)', [])
    .action(async (name: string, options, command: Command) => {
      try {
        // Bare names select the catalog, then the presets outside it (playwright, exa-search, icm).
        // Explicit options retain the manual add path.
        const explicit = ['transport', 'command', 'args', 'url', 'headers', 'env'].some((key) => command.getOptionValueSource(key) === 'cli');
        const entry = explicit ? undefined : getRegistryById(name);
        if (!explicit && !entry && !PREDEFINED_SERVERS[name]) {
          throw new Error(`Unknown catalog server: ${name}. See buddy mcp catalog.`);
        }
        if (entry) {
          if (loadMCPConfig({ includeDisabled: true }).servers.some((server) => server.name === name)) {
            throw new Error(`MCP server already exists: ${name}`);
          }
          const placeholders = [...new Set((entry.args ?? []).flatMap((arg) => [...arg.matchAll(/\{([A-Z_]+)\}/g)].map((m) => m[1]!)))];
          const envNames = [...new Set([...(entry.requiresEnv ?? []), ...placeholders.filter((key) => key !== 'WORKSPACE')])];
          console.log(`Add ${entry.name}: ${entry.description}`);
          console.log(`Command: ${entry.command ?? entry.url ?? ''} ${(entry.args ?? []).join(' ')}`);
          if (envNames.length) console.log(`Set these environment variables before use: ${envNames.join(', ')}`);
          if (!process.stdin.isTTY) throw new Error('MCP server addition cancelled: stdin is not a TTY; confirmation is required to add a catalog server.');
          if (!(await confirmPrompt('Add this server? (y/N): '))) {
            console.log('MCP server addition cancelled.');
            return;
          }
          const configPath = path.join(process.cwd(), '.codebuddy', 'mcp.json');
          const existing = fs.existsSync(configPath) ? JSON.parse(previewText(configPath)) as Record<string, unknown> : {};
          if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('Invalid MCP configuration');
          const key = existing.mcpServers ? 'mcpServers' : existing.servers ? 'servers' : 'mcpServers';
          const servers = existing[key] ?? {};
          if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Invalid MCP server map');
          if (Object.hasOwn(servers, name)) throw new Error(`MCP server already exists: ${name}`);
          const env = Object.fromEntries(envNames.map((key) => [key, `\${${key}}`]));
          const args = entry.args?.map((arg) => arg.replace(/\{([A-Z_]+)\}/g, (_, key: string) => key === 'WORKSPACE' ? '.' : `\${${key}}`));
          const transport = { type: entry.type, ...(entry.type === 'stdio' ? { inheritEnv: false } : {}), ...(entry.command ? { command: entry.command } : {}), ...(args ? { args } : {}), ...(entry.url ? { url: entry.url } : {}), ...(envNames.length ? { env } : {}) };
          existing[key] = { ...servers, [name]: { name, enabled: true, transport } };
          fs.mkdirSync(path.dirname(configPath), { recursive: true });
          writeJsonAtomicSync(configPath, existing, { mode: 0o600 });
          console.log(`Added MCP server: ${name}`);
          return;
        }

        // Check if it's a predefined server
        if (PREDEFINED_SERVERS[name]) {
          const preset = { ...PREDEFINED_SERVERS[name] };
          if (preset.transport?.type === 'stdio') {
            if (!process.stdin.isTTY) throw new Error('MCP server addition cancelled: stdin is not a terminal.');
            console.log(chalk.yellow('Security notice: This MCP server will execute a command on your system.'));
            console.log(chalk.yellow(`  Command: ${preset.transport.command} ${(preset.transport.args || []).join(' ')}`));
            if (!(await confirmPrompt('Do you want to proceed? (y/N): '))) {
              console.log('MCP server addition cancelled.');
              return;
            }
          }
          preset.enabled = true;

          // Inject env vars from CLI --env options or prompt context
          if (preset.transport?.env) {
            const envOverrides: Record<string, string> = {};
            for (const envVar of options.env || []) {
              const [key, value] = envVar.split('=', 2);
              if (key && value) envOverrides[key] = value;
            }
            if (Object.keys(envOverrides).some((key) => Object.hasOwn(preset.transport!.env!, key))) {
              throw new Error('Set preset credentials in the environment, not with --env.');
            }

            // Save references only, including values supplied via --env:
            // the transport resolves ${KEY} when it connects.
            const transportEnv = { ...preset.transport.env };
            for (const key of Object.keys(transportEnv)) {
              transportEnv[key] = `\${${key}}`;
              if (!process.env[key]) {
                console.log(chalk.yellow(`⚠ ${key} is not set. Set it in the environment before using ${name}.`));
              }
            }
            preset.transport = { ...preset.transport, env: transportEnv };
          }

          addMCPServer(preset);
          console.log(chalk.green(`✓ Added predefined MCP server: ${name}`));

          // Try to connect immediately, then drop the probe (same as `mcp test`).
          const manager = getMCPManager();
          try {
            await manager.addServer(preset);
            console.log(chalk.green(`✓ Connected to MCP server: ${name}`));

            const tools = manager.getTools().filter(t => t.serverName === name);
            console.log(chalk.blue(`  Available tools: ${tools.length}`));
          } catch (connectError) {
            console.log(chalk.yellow(`⚠ Server saved but connection failed: ${getErrorMessage(connectError)}`));
            console.log(chalk.yellow('  Check your API key and try: buddy mcp test ' + name));
          } finally {
            await releaseMcpProbe(manager, name);
          }

          return;
        }

        // Custom server
        const transportType = options.transport.toLowerCase();
        
        if (transportType === 'stdio') {
          if (!options.command) {
            logger.error(chalk.red('Error: --command is required for stdio transport'));
            process.exit(1);
          }

          console.log(chalk.yellow('\nSecurity notice: This MCP server will execute a command on your system.'));
          console.log(chalk.yellow(`  Command: ${options.command} ${(options.args || []).join(' ')}`));
          console.log(chalk.yellow('  Only add MCP servers from trusted sources.\n'));

          if (!process.stdin.isTTY) throw new Error('MCP server addition cancelled: stdin is not a terminal.');
          const confirmed = await confirmPrompt('Do you want to proceed? (y/N): ');
          if (!confirmed) {
            console.log('MCP server addition cancelled.');
            return;
          }
        } else if (transportType === 'http' || transportType === 'sse' || transportType === 'streamable_http') {
          if (!options.url) {
            logger.error(chalk.red(`Error: --url is required for ${transportType} transport`));
            process.exit(1);
          }
        } else {
          logger.error(chalk.red('Error: Transport type must be stdio, http, sse, or streamable_http'));
          process.exit(1);
        }

        // Parse environment variables
        const env: Record<string, string> = {};
        for (const envVar of options.env || []) {
          const [key, value] = envVar.split('=', 2);
          if (key && value) {
            env[key] = value;
          }
        }

        // Parse headers
        const headers: Record<string, string> = {};
        for (const header of options.headers || []) {
          const [key, value] = header.split('=', 2);
          if (key && value) {
            headers[key] = value;
          }
        }

        const config = {
          name,
          transport: {
            type: transportType as 'stdio' | 'http' | 'sse' | 'streamable_http',
            command: options.command,
            args: options.args || [],
            url: options.url,
            env,
            headers: Object.keys(headers).length > 0 ? headers : undefined
          }
        };

        addMCPServer(config);
        console.log(chalk.green(`✓ Added MCP server: ${name}`));

        const manager = getMCPManager();
        try {
          await manager.addServer(config);
          console.log(chalk.green(`✓ Connected to MCP server: ${name}`));

          const tools = manager.getTools().filter(t => t.serverName === name);
          console.log(chalk.blue(`  Available tools: ${tools.length}`));
        } finally {
          await releaseMcpProbe(manager, name);
        }

      } catch (error: unknown) {
        logger.error(chalk.red(`Error adding MCP server: ${getErrorMessage(error)}`));
        process.exit(1);
      }
    });

  // Add server from JSON command
  mcpCommand
    .command('add-json <name> <json>')
    .description('Add an MCP server from JSON configuration')
    .option('-y, --yes', 'skip confirmation for stdio MCP servers (required when stdin is not a TTY)')
    .action(async (name: string, jsonConfig: string, options: { yes?: boolean }) => {
      try {
        let config;
        try {
          config = JSON.parse(jsonConfig);
        } catch (_error) {
          logger.error(chalk.red('Error: Invalid JSON configuration'));
          process.exit(1);
        }

        const serverConfig: MCPServerConfig = {
          name,
          transport: {
            type: 'stdio', // default
            command: config.command,
            args: config.args || [],
            env: config.env || {},
            url: config.url,
            headers: config.headers
          }
        };

        // Override transport type if specified
        if (config.transport) {
          if (typeof config.transport === 'string') {
            serverConfig.transport.type = config.transport as 'stdio' | 'http' | 'sse';
          } else if (typeof config.transport === 'object') {
            serverConfig.transport = { ...serverConfig.transport, ...config.transport };
          }
        }

        // Security confirmation for stdio transport
        if (serverConfig.transport?.type === 'stdio' && serverConfig.transport.command) {
          console.log(chalk.yellow('\nSecurity notice: This MCP server will execute a command on your system.'));
          console.log(chalk.yellow(`  Command: ${serverConfig.transport.command} ${(serverConfig.transport.args || []).join(' ')}`));
          console.log(chalk.yellow('  Only add MCP servers from trusted sources.\n'));

          const mode = stdioAddConfirmMode(options.yes === true);
          if (mode === 'abort') {
            logger.error(chalk.red(
              'Error: stdin is not a TTY. Re-run with --yes to confirm adding this stdio MCP server.',
            ));
            process.exit(1);
          }
          if (mode === 'prompt') {
            const confirmed = await confirmPrompt('Do you want to proceed? (y/N): ');
            if (!confirmed) {
              console.log('MCP server addition cancelled.');
              return;
            }
          }
        }

        addMCPServer(serverConfig);
        console.log(chalk.green(`✓ Added MCP server: ${name}`));

        const manager = getMCPManager();
        try {
          await manager.addServer(serverConfig);
          console.log(chalk.green(`✓ Connected to MCP server: ${name}`));

          const tools = manager.getTools().filter(t => t.serverName === name);
          console.log(chalk.blue(`  Available tools: ${tools.length}`));
        } finally {
          await releaseMcpProbe(manager, name);
        }

      } catch (error: unknown) {
        logger.error(chalk.red(`Error adding MCP server: ${getErrorMessage(error)}`));
        process.exit(1);
      }
    });

  // Remove server command
  mcpCommand
    .command('remove <name>')
    .description('Remove an MCP server')
    .addOption(
      new Option('-s, --scope <scope>', 'Which definition to remove when several files define the server')
        .choices(['project', 'settings', 'user', 'all'] satisfies MCPServerRemoveScope[]),
    )
    .action(async (name: string, options: { scope?: MCPServerRemoveScope }) => {
      try {
        const manager = getMCPManager();
        const where = (locations: MCPServerLocation[]) => locations.map((location) => location.path).join(', ');
        const result = options.scope === undefined ? removeMCPServer(name) : removeMCPServer(name, options.scope);
        if (result.removed.length === 0) {
          if (result.remaining.length === 0) throw new Error(`MCP server not found: ${name}`);
          if (options.scope === undefined) {
            throw new Error(`${name} is defined in several files: ${where(result.remaining)}. Nothing was removed; re-run with --scope all, or --scope project|settings|user`);
          }
          throw new Error(`${name} is not defined in the ${options.scope} scope; it is defined in ${where(result.remaining)}`);
        }
        console.log(chalk.green(`✓ Removed ${name} from ${where(result.removed)}`));
        if (result.remaining.length > 0) {
          console.log(chalk.yellow(`⚠ ${name} is still configured in ${where(result.remaining)}; Code Buddy now uses that definition.`));
          return;
        }
        await manager.removeServer(name);
        console.log(chalk.green(`✓ Removed MCP server: ${name}`));
      } catch (error: unknown) {
        logger.error(chalk.red(`Error removing MCP server: ${getErrorMessage(error)}`));
        process.exit(1);
      }
    });

  // List servers command
  mcpCommand
    .command('list')
    .description('List configured MCP servers')
    .action(() => {
      const config = loadMCPConfig({ includeDisabled: true });
      const manager = getMCPManager();
      
      if (config.servers.length === 0) {
        console.log(chalk.yellow('No MCP servers configured'));
        return;
      }

      console.log(chalk.bold('Configured MCP servers:'));
      console.log();

      for (const server of config.servers) {
        const isConnected = manager.getServers().includes(server.name);
        const status = server.enabled === false
          ? chalk.yellow('○ Disabled')
          : isConnected
            ? chalk.green('✓ Connected')
            : chalk.red('✗ Disconnected');
        
        console.log(`${chalk.bold(server.name)}: ${status}`);
        
        // Display transport information
        if (server.transport) {
          console.log(`  Transport: ${server.transport.type}`);
          if (server.transport.type === 'stdio') {
            console.log(`  Command: ${server.transport.command} ${(server.transport.args || []).join(' ')}`);
          } else if (server.transport.type === 'http' || server.transport.type === 'sse') {
            console.log(`  URL: ${server.transport.url}`);
          }
        } else if (server.command) {
          // Legacy format
          console.log(`  Command: ${server.command} ${(server.args || []).join(' ')}`);
        }
        
        if (isConnected) {
          const transportType = manager.getTransportType(server.name);
          if (transportType) {
            console.log(`  Active Transport: ${transportType}`);
          }
          
          const tools = manager.getTools().filter(t => t.serverName === server.name);
          console.log(`  Tools: ${tools.length}`);
          printPromptFootprint(tools);
          if (tools.length > 0) {
            tools.forEach(tool => {
              const displayName = tool.name.replace(`mcp__${server.name}__`, '');
              console.log(`    - ${displayName}: ${tool.description}`);
            });
          }
        }
        
        console.log();
      }
    });

  mcpCommand
    .command('audit [name]')
    .description('Measure MCP prompt footprint by server and tool')
    .option('--all', 'Include disabled servers')
    .option('--json', 'Output machine-readable JSON')
    .action(async (name: string | undefined, options: { all?: boolean; json?: boolean }) => {
      const inventory = loadMCPConfig({ includeDisabled: true }).servers;
      const selected = name
        ? inventory.filter(server => server.name === name)
        : inventory.filter(server => options.all || server.enabled !== false);

      if (selected.length === 0) {
        logger.error(chalk.red(name ? `MCP server ${name} not found` : 'No MCP servers selected'));
        process.exit(1);
      }

      const manager = getMCPManager();
      const reports: Array<ReturnType<typeof buildPromptFootprintReport> & { error?: string }> = [];
      for (const server of selected) {
        const wasConnected = manager.getServers().includes(server.name);
        try {
          if (!wasConnected) await manager.addServer(server);
          const tools = manager.getTools().filter(tool => tool.serverName === server.name);
          reports.push(buildPromptFootprintReport(server.name, server.enabled !== false, tools));
        } catch (error) {
          reports.push({
            ...buildPromptFootprintReport(server.name, server.enabled !== false, []),
            error: getErrorMessage(error),
          });
        } finally {
          if (!wasConnected && manager.getServers().includes(server.name)) {
            await manager.removeServer(server.name);
          }
        }
      }

      if (options.json) {
        console.log(JSON.stringify({ servers: reports }, null, 2));
        return;
      }

      console.log(chalk.bold('MCP prompt footprint audit:'));
      for (const report of reports) {
        console.log(`\n${chalk.bold(report.server)}${report.enabled ? '' : ' (disabled)'}`);
        if (report.error) {
          console.log(chalk.red(`  Error: ${report.error}`));
          continue;
        }
        console.log(`  Tools: ${report.toolCount}`);
        console.log(`  Full catalog: ~${report.estimatedTokens.toLocaleString()} tokens (${report.characters.toLocaleString()} chars)`);
        if (report.heaviestTools.length > 0) {
          console.log('  Heaviest tools:');
          for (const tool of report.heaviestTools) {
            const displayName = tool.name.replace(`mcp__${report.server}__`, '');
            console.log(`    - ${displayName}: ~${tool.estimatedTokens.toLocaleString()} tokens`);
          }
        }
      }
      const total = reports.reduce((sum, report) => sum + report.estimatedTokens, 0);
      console.log(`\nTotal full catalogs: ~${total.toLocaleString()} tokens before RAG selection`);
    });

  // Test server command
  mcpCommand
    .command('test <name>')
    .description('Test connection to an MCP server')
    .action(async (name: string) => {
      const manager = getMCPManager();
      let connected = false;
      try {
        const config = loadMCPConfig();
        const serverConfig = config.servers.find(s => s.name === name);
        
        if (!serverConfig) {
          logger.error(chalk.red(`Server ${name} not found`));
          process.exit(1);
        }

        console.log(chalk.blue(`Testing connection to ${name}...`));
        
        await manager.addServer(serverConfig);
        connected = true;
        
        const tools = manager.getTools().filter(t => t.serverName === name);
        console.log(chalk.green(`✓ Successfully connected to ${name}`));
        console.log(chalk.blue(`  Available tools: ${tools.length}`));
        printPromptFootprint(tools);
        
        if (tools.length > 0) {
          console.log('  Tools:');
          tools.forEach(tool => {
            const displayName = tool.name.replace(`mcp__${name}__`, '');
            console.log(`    - ${displayName}: ${tool.description}`);
          });
        }

      } catch (error: unknown) {
        logger.error(chalk.red(`✗ Failed to connect to ${name}: ${getErrorMessage(error)}`));
        process.exit(1);
      } finally {
        // Probe only: drop the client/stdio child so the CLI can exit.
        if (connected) {
          await releaseMcpProbe(manager, name);
        }
      }
    });

  registerMCPInvocationCommands(mcpCommand);
  return mcpCommand;
}
