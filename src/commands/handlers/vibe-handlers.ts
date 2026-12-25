/**
 * Vibe Handlers - Mistral Vibe CLI-inspired command handlers
 *
 * Implements:
 * - /reload - Reload configuration
 * - /log - Show log file info
 * - /compact - Compact conversation history
 * - /tools - List and filter tools
 * - /vim - Toggle vim mode
 * - /config - Validate configuration files
 */

import { fallbackData } from '../../config/model-fallbacks.js';
import type { CommandHandlerResult } from './branch-handlers.js';
import { failureFlag } from '../slash-failure.js';

// ============================================================================
// /reload - Reload Configuration
// ============================================================================

export async function handleReload(): Promise<CommandHandlerResult> {
  const lines: string[] = [];

  lines.push('Reloading Configuration');
  lines.push('='.repeat(50));

  try {
    // Reload settings manager
    const { getSettingsManager } = await import('../../utils/settings-manager.js');
    const settingsManager = getSettingsManager();
    settingsManager.loadUserSettings();
    lines.push('  [OK] User settings reloaded');

    // Reload slash commands
    const { getSlashCommandManager } = await import('../slash-commands.js');
    const slashManager = getSlashCommandManager();
    slashManager.reload();
    lines.push('  [OK] Slash commands reloaded');

    // Reload custom agents
    try {
      const { resetCustomAgentLoader } = await import('../../agent/custom/custom-agent-loader.js');
      resetCustomAgentLoader();
      lines.push('  [OK] Custom agents reloaded');
    } catch {
      lines.push('  [--] Custom agents (not initialized)');
    }

    // Note about themes
    lines.push('  [--] Themes (restart required for changes)');
    lines.push('  [--] Session limits from config.toml apply at startup, not during this session');

    // Reset tool filter
    try {
      const { resetToolFilter } = await import('../../utils/tool-filter.js');
      resetToolFilter();
      lines.push('  [OK] Tool filter reset');
    } catch {
      lines.push('  [--] Tool filter (not initialized)');
    }

    lines.push('');
    lines.push('Configuration reloaded successfully.');

  } catch (error) {
    lines.push(`  [ERROR] Failed to reload: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    handled: true,
...failureFlag(lines.join('\n')),
    entry: {
      type: 'assistant',
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /log - Show Log Information
// ============================================================================

export async function handleLog(): Promise<CommandHandlerResult> {
  const { formatLogInfo } = await import('../../utils/interactive-setup.js');

  return {
    handled: true,
...failureFlag(formatLogInfo()),
    entry: {
      type: 'assistant',
      content: formatLogInfo(),
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /compact - Compact Conversation
// ============================================================================

export async function handleCompact(
  args: string[],
  conversationHistory?: Array<{ type: string; content: string }>
): Promise<CommandHandlerResult> {
  const lines: string[] = [];

  lines.push('Compacting Conversation');
  lines.push('='.repeat(50));

  if (!conversationHistory || conversationHistory.length === 0) {
    lines.push('No conversation history to compact.');
    return {
      handled: true,
...failureFlag(lines.join('\n')),
      entry: {
        type: 'assistant',
        content: lines.join('\n'),
        timestamp: new Date(),
      },
    };
  }

  // Calculate current token estimate
  const estimateTokens = (text: string) => Math.ceil(text.length / 4);
  const currentTokens = conversationHistory.reduce(
    (sum, entry) => sum + estimateTokens(entry.content || ''),
    0
  );

  lines.push(`Current messages: ${conversationHistory.length}`);
  lines.push(`Estimated tokens: ${currentTokens.toLocaleString()}`);
  lines.push('');

  // The actual compaction is handled by the middleware
  // This command triggers a compact signal
  lines.push('Compaction will be applied on the next message.');
  lines.push('The system will summarize older messages to free up context space.');
  lines.push('');
  lines.push('Tip: You can also use /clear to start a fresh conversation.');

  return {
    handled: true,
...failureFlag(lines.join('\n')),
    compactionRequested: true,
    entry: {
      type: 'assistant',
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /tools - List and Filter Tools
// ============================================================================

export async function handleTools(args: string[]): Promise<CommandHandlerResult> {
  const action = args[0]?.toLowerCase() || 'list';
  const lines: string[] = [];

  try {
    const { getAllCodeBuddyTools, initializeMCPServers } = await import('../../codebuddy/tools.js');
    const {
      getToolFilter,
      setToolFilter,
      resetToolFilter,
      filterTools,
      parsePatterns,
    } = await import('../../utils/tool-filter.js');

    const mcpDisabled =
      process.env.CODEBUDDY_DISABLE_MCP === 'true' || process.env.CODEBUDDY_DISABLE_MCP === '1';
    if (!mcpDisabled) {
      // /tools is a listing command: wait for MCP init (per-server timeout)
      // so connected tools are actually in the list instead of racing startup.
      await initializeMCPServers().catch(() => undefined);
    }

    const allTools = await getAllCodeBuddyTools();

    switch (action) {
      case 'list': {
        const currentFilter = getToolFilter();
        const result = filterTools(allTools, currentFilter);

        lines.push('Available Tools');
        lines.push('='.repeat(50));
        lines.push(`Total: ${result.filteredCount}/${result.originalCount} enabled`);
        lines.push('');

        // Group tools by category
        const categories: Record<string, string[]> = {
          'File Operations': [],
          'Search': [],
          'Git': [],
          'Code Intelligence': [],
          'Multimodal': [],
          'System': [],
          'MCP': [],
          'Other': [],
        };

        const pushToCategory = (category: string, name: string): void => {
          const bucket = categories[category];
          // Categories is initialized with all eight keys above, so the bucket
          // always exists; guard satisfies noUncheckedIndexedAccess without
          // altering behavior.
          if (bucket === undefined) {
            return;
          }
          bucket.push(name);
        };

        for (const tool of result.tools) {
          const name = tool.function.name;

          if (name.includes('file') || name.includes('create') || name.includes('view')) {
            pushToCategory('File Operations', name);
          } else if (name.includes('search') || name.includes('find')) {
            pushToCategory('Search', name);
          } else if (name.includes('git')) {
            pushToCategory('Git', name);
          } else if (name.includes('symbol') || name.includes('reference') || name.includes('definition')) {
            pushToCategory('Code Intelligence', name);
          } else if (['pdf', 'audio', 'video', 'screenshot', 'ocr', 'diagram', 'qr'].includes(name)) {
            pushToCategory('Multimodal', name);
          } else if (name === 'bash' || name.includes('clipboard') || name.includes('archive')) {
            pushToCategory('System', name);
          } else if (name.startsWith('mcp__')) {
            pushToCategory('MCP', name);
          } else {
            pushToCategory('Other', name);
          }
        }

        for (const [category, tools] of Object.entries(categories)) {
          if (tools.length > 0) {
            lines.push(`${category}:`);
            lines.push(`  ${tools.join(', ')}`);
            lines.push('');
          }
        }

        if (result.filtered.length > 0) {
          lines.push(`Filtered out: ${result.filtered.length} tools`);
        }
        break;
      }

      case 'filter': {
        const pattern = args.slice(1).join(' ');
        if (!pattern) {
          lines.push('Usage: /tools filter <pattern>');
          lines.push('');
          lines.push('Examples:');
          lines.push('  /tools filter bash,search,*file*');
          lines.push('  /tools filter !web_*');
          break;
        }

        const enabledPatterns = parsePatterns(pattern);
        setToolFilter({
          enabledPatterns,
          disabledPatterns: [],
        });

        const result = filterTools(allTools, getToolFilter());
        lines.push(`Tool filter applied: ${result.filteredCount}/${result.originalCount} tools enabled`);
        lines.push('');
        lines.push('Enabled tools:');
        lines.push(`  ${result.tools.map(t => t.function.name).join(', ')}`);
        break;
      }

      case 'reset': {
        resetToolFilter();
        lines.push('Tool filter reset. All tools are now enabled.');
        lines.push(`Total: ${allTools.length} tools available`);
        break;
      }

      default:
        lines.push('Usage: /tools [list|filter <pattern>|reset]');
        lines.push('');
        lines.push('Actions:');
        lines.push('  list   - List all available tools');
        lines.push('  filter - Filter tools by pattern (glob/regex)');
        lines.push('  reset  - Reset to show all tools');
    }

  } catch (error) {
    lines.push(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    handled: true,
...failureFlag(lines.join('\n')),
    entry: {
      type: 'assistant',
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /vim - Toggle Vim Mode
// ============================================================================

export async function handleVimMode(args: string[]): Promise<CommandHandlerResult> {
  const action = args[0]?.toLowerCase() || 'status';
  const lines: string[] = [];

  const isVimMode = process.env.GROK_VIM_MODE === 'true';

  switch (action) {
    case 'on':
      process.env.GROK_VIM_MODE = 'true';
      lines.push('Vim mode: ENABLED');
      lines.push('');
      lines.push('Keybindings:');
      lines.push('  ESC     - Enter normal mode');
      lines.push('  i       - Enter insert mode');
      lines.push('  v       - Enter visual mode');
      lines.push('  h/j/k/l - Move cursor');
      lines.push('  w/b     - Word forward/backward');
      lines.push('  0/$     - Start/end of line');
      lines.push('  dd      - Delete line');
      lines.push('  yy      - Yank (copy) line');
      lines.push('  p       - Paste');
      lines.push('  u       - Undo');
      lines.push('');
      lines.push('Note: Restart the session for changes to take effect.');
      break;

    case 'off':
      process.env.GROK_VIM_MODE = 'false';
      lines.push('Vim mode: DISABLED');
      lines.push('Using standard input mode.');
      break;

    case 'toggle':
      process.env.GROK_VIM_MODE = isVimMode ? 'false' : 'true';
      lines.push(`Vim mode: ${!isVimMode ? 'ENABLED' : 'DISABLED'}`);
      break;

    case 'status':
    default:
      lines.push('Vim Mode Status');
      lines.push('='.repeat(30));
      lines.push(`Current: ${isVimMode ? 'ENABLED' : 'DISABLED'}`);
      lines.push('');
      lines.push('Commands:');
      lines.push('  /vim on     - Enable vim mode');
      lines.push('  /vim off    - Disable vim mode');
      lines.push('  /vim toggle - Toggle vim mode');
      lines.push('');
      lines.push('You can also use --vim flag when starting grok.');
  }

  return {
    handled: true,
...failureFlag(lines.join('\n')),
    entry: {
      type: 'assistant',
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /config - Configuration Validation
// ============================================================================

function isConfigBatch(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function handleConfig(args: string[]): Promise<CommandHandlerResult> {
  const action = args[0]?.toLowerCase() || 'validate';
  const lines: string[] = [];
  let failed = false;

  try {
    const {
      handleConfigValidateCommand,
      getZodConfigValidator,
      ZOD_SCHEMAS,
    } = await import('../../utils/config-validator.js');

    switch (action) {
      case 'validate': {
        // Run full validation
        const report = await handleConfigValidateCommand();
        const validationFailed = report.includes('[ERROR] Configuration validation failed');
        return {
          handled: true,
          ...(validationFailed ? { failed: true } : {}),
          entry: {
            type: 'assistant',
            content: report,
            timestamp: new Date(),
          },
        };
      }

      case 'show': {
        // Show current configuration values
        const { getSettingsManager } = await import('../../utils/settings-manager.js');
        const settingsManager = getSettingsManager();

        lines.push('Current Configuration');
        lines.push('='.repeat(50));
        lines.push('');

        // User settings
        const userSettings = settingsManager.loadUserSettings();
        lines.push('--- User Settings (~/.codebuddy/user-settings.json) ---');
        lines.push(`  provider: ${userSettings.provider || '(detected at startup)'}`);
        lines.push(`  defaultModel: ${userSettings.defaultModel || '(default of the provider)'}`);
        lines.push(`  baseURL: ${userSettings.baseURL || '(address of the provider)'}`);
        lines.push(`  apiKey: ${userSettings.apiKey ? '[SET]' : '[NOT SET]'}`);
        lines.push(`  models: ${userSettings.models?.length || 0} configured`);
        lines.push('');

        // Project settings
        const projectSettings = settingsManager.loadProjectSettings();
        lines.push('--- Project Settings (.codebuddy/settings.json) ---');
        lines.push(`  model: ${projectSettings.model || '(using default)'}`);
        lines.push('');

        // Environment variables
        lines.push('--- Environment Variables ---');
        const envVars = [
          'GROK_API_KEY',
          'GROK_BASE_URL',
          'GROK_MODEL',
          'MORPH_API_KEY',
          'YOLO_MODE',
          'MAX_COST',
          'DEBUG',
        ];
        for (const key of envVars) {
          const value = process.env[key];
          if (value) {
            // Mask sensitive values
            if (key.includes('KEY') || key.includes('SECRET')) {
              lines.push(`  ${key}: [SET]`);
            } else {
              lines.push(`  ${key}: ${value}`);
            }
          }
        }
        lines.push('');
        break;
      }

      case 'set': {
        // Set a config value: /config set [--dry-run] [--json] <key> <value>
        // Or batch: /config set --json '{"key": "value", ...}'
        const setArgs = args.slice(1);
        const isDryRun = setArgs.includes('--dry-run');
        const isJson = setArgs.includes('--json');

        // Remove flags from args
        const cleanArgs = setArgs.filter(a => a !== '--dry-run' && a !== '--json');

        if (cleanArgs.length === 0) {
          failed = true;
          lines.push('Usage: /config set [--dry-run] [--json] <key> <value>');
          lines.push('');
          lines.push('Set a TOML config value by dot-notation key path.');
          lines.push('');
          lines.push('Options:');
          lines.push('  --dry-run  Preview the change without writing');
          lines.push('  --json     Batch JSON mode or structured output');
          lines.push('');
          lines.push('Examples:');
          lines.push('  /config set middleware.max_turns 200');
          lines.push('  /config set ui.streaming false');
          lines.push(`  /config set active_model ${fallbackData.modelExamples.grok}`);
          lines.push('  /config set agent.yolo_mode true');
          lines.push('  /config set --dry-run middleware.max_cost 50');
          lines.push('  /config set --json \'{"middleware.max_turns": 200, "ui.theme": "dark"}\'');
          lines.push('');
          lines.push('SecretRef values:');
          lines.push('  /config set providers.xai.api_key_env ${env:MY_API_KEY}');
          break;
        }

        const { setConfigValue, setConfigBatch } = await import('../../config/config-mutator.js');

        // Batch JSON mode: single argument is a JSON string
        if (isJson && cleanArgs.length === 1) {
          const batchJson = cleanArgs[0] ?? '';
          try {
            const batch: unknown = JSON.parse(batchJson);
            if (!isConfigBatch(batch) || Object.keys(batch).length === 0) {
              failed = true;
              lines.push('Error: batch JSON must be a non-empty object of dot-notation keys');
              break;
            }
            const results = await setConfigBatch(batch, { dryRun: isDryRun, json: isJson });

            lines.push(isDryRun ? 'Config Set (Dry Run)' : 'Config Set (Batch)');
            lines.push('='.repeat(50));
            lines.push('');

            for (const result of results) {
              if (result.success) {
                lines.push(`  [OK] ${result.key}: ${JSON.stringify(result.oldValue)} -> ${JSON.stringify(result.newValue)}`);
                if (result.warning) {
                  lines.push(`       Warning: ${result.warning}`);
                }
              } else {
                lines.push(`  [FAIL] ${result.key}: ${result.error}`);
              }
            }

            const successCount = results.filter(r => r.success).length;
            if (successCount < results.length) failed = true;
            lines.push('');
            lines.push(`${successCount}/${results.length} values ${isDryRun ? 'would be ' : ''}set successfully.`);
          } catch (parseErr) {
            failed = true;
            lines.push(`Error: Invalid JSON — ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
          }
          break;
        }

        // Single key-value: /config set <key> <value>
        if (cleanArgs.length < 2) {
          failed = true;
          lines.push('Error: /config set requires <key> <value>');
          lines.push('');
          lines.push('Example: /config set middleware.max_turns 200');
          break;
        }

        const keyPath = cleanArgs[0];
        if (keyPath === undefined) {
          failed = true;
          lines.push('Error: /config set requires <key> <value>');
          lines.push('');
          lines.push('Example: /config set middleware.max_turns 200');
          break;
        }
        // Join remaining args as value (handles values with spaces)
        const rawValue = cleanArgs.slice(1).join(' ');

        // Try to parse as JSON value for objects/arrays, otherwise treat as string
        let parsedValue: unknown = rawValue;
        try {
          // Try JSON parse for objects, arrays, numbers, booleans
          const jsonParsed = JSON.parse(rawValue);
          parsedValue = jsonParsed;
        } catch {
          // Not valid JSON — keep as string
        }

        const result = await setConfigValue(keyPath, parsedValue, { dryRun: isDryRun, json: isJson });
        if (!result.success) failed = true;

        if (isJson) {
          lines.push(JSON.stringify(result, null, 2));
        } else if (result.success) {
          lines.push(isDryRun ? 'Config Set (Dry Run Preview)' : 'Config Set');
          lines.push('='.repeat(50));
          lines.push('');
          lines.push(`  Key:       ${result.key}`);
          lines.push(`  Old value: ${JSON.stringify(result.oldValue)}`);
          lines.push(`  New value: ${JSON.stringify(result.newValue)}`);
          if (isDryRun) {
            lines.push('');
            lines.push('  (No changes written — dry run mode)');
          }
          if (result.warning) {
            lines.push('');
            lines.push(`  Warning: ${result.warning}`);
          }
        } else {
          lines.push('Config Set Failed');
          lines.push('='.repeat(50));
          lines.push('');
          lines.push(`  Key:   ${result.key}`);
          lines.push(`  Error: ${result.error}`);
        }
        break;
      }

      case 'defaults': {
        // Show default values for a schema
        const schemaName = args[1] || 'settings.json';
        const validator = getZodConfigValidator();
        const defaults = validator.getDefaults(schemaName);

        if (defaults) {
          lines.push(`Default Values for ${schemaName}`);
          lines.push('='.repeat(50));
          lines.push('');
          lines.push(JSON.stringify(defaults, null, 2));
        } else {
          failed = true;
          lines.push(`Unknown schema: ${schemaName}`);
          lines.push('');
          lines.push('Available schemas:');
          for (const name of Object.keys(ZOD_SCHEMAS)) {
            lines.push(`  - ${name}`);
          }
        }
        break;
      }

      case 'docs': {
        // Generate documentation for a schema
        const schemaName = args[1] || 'settings.json';
        const validator = getZodConfigValidator();
        const docs = validator.generateDocs(schemaName);
        lines.push(docs);
        break;
      }

      case 'schemas': {
        // List available schemas
        lines.push('Available Configuration Schemas');
        lines.push('='.repeat(50));
        lines.push('');
        for (const name of Object.keys(ZOD_SCHEMAS)) {
          lines.push(`  - ${name}`);
        }
        lines.push('');
        lines.push('Use "/config defaults <schema>" to see default values');
        lines.push('Use "/config docs <schema>" to see documentation');
        break;
      }

      default:
        failed = true;
        lines.push('Configuration Management');
        lines.push('='.repeat(50));
        lines.push('');
        lines.push('Usage: /config <action> [options]');
        lines.push('');
        lines.push('Actions:');
        lines.push('  validate              - Validate all configuration files');
        lines.push('  show                  - Show current configuration values');
        lines.push('  set <key> <value>     - Set a config value (dot-notation)');
        lines.push('  set --dry-run <k> <v> - Preview a config change');
        lines.push('  set --json \'{}\'       - Batch set from JSON');
        lines.push('  defaults <name>       - Show default values for a schema');
        lines.push('  docs <name>           - Show documentation for a schema');
        lines.push('  schemas               - List available configuration schemas');
        lines.push('');
        lines.push('Examples:');
        lines.push('  /config validate');
        lines.push('  /config show');
        lines.push('  /config set middleware.max_turns 200');
        lines.push('  /config set --dry-run ui.streaming false');
        lines.push('  /config defaults settings.json');
        lines.push('  /config docs user-settings.json');
    }

  } catch (error) {
    failed = true;
    lines.push('Configuration Error');
    lines.push('='.repeat(50));
    lines.push(`Error: ${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    handled: true,
    ...(failed ? { failed: true } : {}),
    entry: {
      type: 'assistant',
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}
