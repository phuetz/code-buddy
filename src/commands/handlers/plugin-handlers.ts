import fs from 'fs-extra';
import path from 'path';
import type { CommandHandlerResult } from './branch-handlers.js';
import { getPluginMarketplace, noRegistryConfiguredMessage } from '../../plugins/marketplace.js';
import { getPluginManager } from '../../plugins/plugin-manager.js';
import { installPluginFromGit, isGitPluginSource } from '../../plugins/git-plugin-installer.js';
import { failureFlag } from '../slash-failure.js';

/** Split `/plugins install <source> [--ref <ref>]` arguments. */
function parseInstallArgs(rest: string[]): { source?: string; ref?: string; error?: string } {
  const words = rest.filter((word) => word.length > 0);
  let source: string | undefined;
  let ref: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (word === '--ref') {
      const value = words[i + 1];
      if (!value) return { error: 'Usage: /plugins install <source> --ref <tag|branch|commit>' };
      ref = value;
      i++;
    } else if (word.startsWith('--ref=')) {
      ref = word.slice('--ref='.length);
    } else if (source === undefined) {
      source = word;
    } else {
      return { error: `Unexpected argument "${word}". Usage: /plugins install <source> [--ref <ref>]` };
    }
  }
  return { ...(source !== undefined ? { source } : {}), ...(ref !== undefined ? { ref } : {}) };
}

/** Clone at the requested ref, then hand the plugin to PluginManager's trust gate. */
async function installFromGit(source: string, ref: string | undefined): Promise<string> {
  const pluginManager = getPluginManager();
  const result = await installPluginFromGit({
    source,
    ...(ref !== undefined ? { ref } : {}),
    pluginDir: pluginManager.getPluginDir(),
  });
  const lines = [
    `✅ Installed ${result.pluginId} v${result.version} from ${result.url}`,
    `   ref: ${result.ref ?? '(default branch)'} — commit ${result.commit}`,
    `   path: ${result.path}`,
  ];
  if (!pluginManager.isPluginTrusted(result.pluginId)) {
    lines.push(
      `   Not loaded: "${result.pluginId}" is not trusted. Review its code, then run /plugins trust ${result.pluginId}.`,
    );
    return lines.join('\n');
  }
  const loaded = await pluginManager.loadPlugin(result.path);
  if (!loaded) {
    lines[0] = `❌ Installed ${result.pluginId} v${result.version}, but loading failed (see logs)`;
    return lines.join('\n');
  }
  lines.push(`   Loaded (${pluginManager.getPlugin(result.pluginId)?.status}).`);
  return lines.join('\n');
}

/**
 * Plugins - Manage plugin marketplace and local plugins
 */
export async function handlePlugins(args: string[]): Promise<CommandHandlerResult> {
  const marketplace = getPluginMarketplace();
  const pluginManager = getPluginManager();
  const action = args[0] || 'status';
  const param = args.slice(1).join(' ');

  let content = '';

  try {
    switch (action) {
      case 'list':
        // Get plugins from both systems (legacy marketplace and new plugin manager)
        const installed = marketplace.getInstalled();
        const loaded = pluginManager.getAllPlugins();
        
        if (installed.length === 0 && loaded.length === 0) {
          content = 'No plugins installed or loaded. Use /plugins search <query> to find plugins.';
        } else {
          content = '📦 Installed Plugins:\n\n';
          
          if (loaded.length > 0) {
            content += 'Running (New System):\n';
            loaded.forEach(p => {
              const statusIcon = p.status === 'active' ? '🟢' : p.status === 'error' ? '🔴' : '⚪';
              content += `${statusIcon} ${p.manifest.name} (v${p.manifest.version}) - ${p.manifest.description}\n`;
            });
            content += '\n';
          }

          if (installed.length > 0) {
            content += 'Installed (Legacy):\n';
            installed.forEach(p => {
              const status = p.enabled ? '✅' : '❌';
              content += `${status} ${p.id} v${p.version} - ${p.description}\n`;
            });
          }
        }
        break;

      case 'search':
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins search <query>'),
            entry: {
              type: 'assistant',
              content: 'Usage: /plugins search <query>',
              timestamp: new Date(),
            },
          };
        }
        if (!marketplace.isRegistryConfigured()) {
          return {
            handled: true,
            failed: true,
            entry: { type: 'assistant', content: noRegistryConfiguredMessage(), timestamp: new Date() },
          };
        }
        content = '🔍 Searching marketplace...\n\n';
        const results = await marketplace.search(param);
        if (results.length === 0) {
          content += 'No plugins found matching your query.';
        } else {
          results.forEach(r => {
            content += `• ${r.id} v${r.version} by ${r.author}\n`;
            content += `  ${r.description}\n\n`;
          });
          content += 'Use /plugins install <id> to install a plugin.';
        }
        break;

      case 'install': {
        const { source, ref, error: refError } = parseInstallArgs(args.slice(1));
        if (!source || refError) {
          const usage = refError ?? 'Usage: /plugins install <owner/repo|https-url|absolute-path> [--ref <tag|branch|commit>]';
          return {
            handled: true,
...failureFlag(usage),
            entry: {
              type: 'assistant',
              content: usage,
              timestamp: new Date(),
            },
          };
        }
        if (ref !== undefined || isGitPluginSource(source)) {
          content = await installFromGit(source, ref);
          break;
        }
        // Legacy marketplace id (placeholder module, kept as before).
        const installedPlugin = await marketplace.install(param);
        content = `Created a placeholder module for ${installedPlugin?.name} v${installedPlugin?.version}; this is not the downloaded plugin code.`;
        break;
      }

      case 'reload': {
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins reload <id>'),
            entry: { type: 'assistant', content: 'Usage: /plugins reload <id>', timestamp: new Date() },
          };
        }
        const reloaded = await pluginManager.reloadPlugin(param);
        content = reloaded.success ? `✅ ${reloaded.message}` : `❌ ${reloaded.message}`;
        break;
      }

      case 'trust': {
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins trust <id>'),
            entry: { type: 'assistant', content: 'Usage: /plugins trust <id>', timestamp: new Date() },
          };
        }
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(param)) {
          content = `❌ Invalid plugin id "${param}"`;
          break;
        }
        const pluginPath = path.join(pluginManager.getPluginDir(), param);
        if (!(await fs.pathExists(path.join(pluginPath, 'manifest.json')))) {
          content = `❌ Plugin "${param}" not found in ${pluginManager.getPluginDir()}`;
          break;
        }
        await pluginManager.trustPlugin(param);
        if (pluginManager.getPlugin(param)) {
          content = `✅ Plugin ${param} trusted (already loaded).`;
          break;
        }
        const loadedNow = await pluginManager.loadPlugin(pluginPath);
        const status = pluginManager.getPlugin(param)?.status;
        content = loadedNow
          ? `✅ Plugin ${param} trusted and loaded (${status}).`
          : `❌ Plugin ${param} trusted but failed to load (see logs).`;
        break;
      }

      case 'update':
        return {
          handled: true,
          failed: true,
          entry: { type: 'assistant', content: 'Plugin update is unavailable: marketplace installation only creates a placeholder module.', timestamp: new Date() },
        };

      case 'uninstall':
      case 'remove':
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins uninstall <id>'),
            entry: {
              type: 'assistant',
              content: 'Usage: /plugins uninstall <id>',
              timestamp: new Date(),
            },
          };
        }
        await marketplace.uninstall(param);
        content = `✅ Successfully uninstalled ${param}`;
        break;
        
      case 'enable':
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins enable <id>'),
            entry: { type: 'assistant', content: 'Usage: /plugins enable <id>', timestamp: new Date() }
          };
        }
        const activated = await pluginManager.activatePlugin(param);
        if (activated) {
          content = `✅ Plugin ${param} activated`;
        } else {
          content = `❌ Failed to activate plugin ${param} (or not found)`;
        }
        break;

      case 'disable':
        if (!param) {
          return {
            handled: true,
...failureFlag('Usage: /plugins disable <id>'),
            entry: { type: 'assistant', content: 'Usage: /plugins disable <id>', timestamp: new Date() }
          };
        }
        const deactivated = await pluginManager.deactivatePlugin(param);
        if (deactivated) {
          content = `✅ Plugin ${param} deactivated`;
        } else {
          content = `❌ Failed to deactivate plugin ${param}`;
        }
        break;

      case 'status':
      default:
        // Combine status from both
        const legacyStatus = marketplace.formatStatus();
        const loadedPlugins = pluginManager.getAllPlugins();
        
        content = `🔌 Plugin System Status\n${'='.repeat(30)}\n\n`;
        content += `Active Plugins: ${loadedPlugins.filter(p => p.status === 'active').length}\n`;
        content += `Loaded Plugins: ${loadedPlugins.length}\n\n`;
        
        if (loadedPlugins.length > 0) {
          content += `Running:\n`;
          loadedPlugins.forEach(p => {
            content += `  • ${p.manifest.name}: ${p.status.toUpperCase()}\n`;
          });
          content += '\n';
        }
        
        content += `Legacy Marketplace:\n${legacyStatus}`;
        break;
    }

    return {
      handled: true,
...failureFlag(content),
      entry: {
        type: 'assistant',
        content,
        timestamp: new Date(),
      },
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      handled: true,
...failureFlag(`❌ Plugin error: ${errorMessage}`),
      entry: {
        type: 'assistant',
        content: `❌ Plugin error: ${errorMessage}`,
        timestamp: new Date(),
      },
    };
  }
}

/**
 * /plugin — Owner-gated singular alias for /plugins.
 * Only available in local terminal sessions (not remote channels).
 * Native Engine v2026.3.14 alignment.
 */
export async function handlePlugin(args: string[]): Promise<CommandHandlerResult> {
  // Owner gate: only allow in local (non-channel) sessions
  const isLocal = !process.env.CODEBUDDY_CHANNEL_ID;
  if (!isLocal) {
    return {
      handled: true,
...failureFlag('/plugin is restricted to local terminal sessions (owner-only).'),
      entry: {
        type: 'assistant',
        content: '/plugin is restricted to local terminal sessions (owner-only).',
        timestamp: new Date(),
      },
    };
  }

  // Delegate to /plugins handler
  return handlePlugins(args);
}
