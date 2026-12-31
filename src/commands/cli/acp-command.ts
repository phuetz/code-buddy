/**
 * `buddy acp` — run Code Buddy as an ACP (Agent Client Protocol) agent over
 * stdio, so editors (Zed, JetBrains, Neovim plugins) can spawn it as an agent
 * subprocess. Setup guide: docs/acp-editor-integration.md.
 *
 * Zed config example (`~/.config/zed/settings.json`):
 *   "agent_servers": {
 *     "Code Buddy": { "type": "custom", "command": "buddy", "args": ["acp"] }
 *   }
 *
 * stdout is reserved for the newline-delimited JSON-RPC protocol channel. The
 * protocol writer captures the real stdout before anything else runs, then
 * `process.stdout.write` is redirected to stderr: a stray `console.log` deep
 * in the engine can no longer corrupt the channel.
 */

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { Writable } from 'stream';
import { fileURLToPath } from 'url';
import type { Command } from 'commander';
import type { AcpPromptRunner, AcpSessionModesConfig, AcpSessionModelsConfig } from '../../protocols/acp/acp-stdio-server.js';
import type { PermissionMode } from '../../security/permission-modes.js';

const PERMISSION_MODES: readonly PermissionMode[] = ['default', 'plan', 'acceptEdits', 'dontAsk', 'bypassPermissions'];

const MODE_LABELS: Record<PermissionMode, { name: string; description: string }> = {
  default: { name: 'Demander', description: 'Demande la permission avant chaque modification ou commande sensible.' },
  acceptEdits: { name: 'Accepter les modifications', description: 'Modifications de fichiers acceptées ; les commandes demandent toujours.' },
  plan: { name: 'Plan (lecture seule)', description: 'Analyse et propose, sans écrire ni exécuter.' },
  dontAsk: { name: 'Ne pas demander', description: 'Exécute sans demander ce qui n’est pas destructeur.' },
  bypassPermissions: { name: 'Sans permission', description: 'Tout est accepté sans confirmation.' },
};

export interface AcpCommandOptions {
  model?: string;
  models?: string;
  permissionMode?: string;
  maxToolRounds?: string;
  runner?: string;
}

/** Take stdout for the protocol; everything else written to stdout goes to stderr. */
export function reserveStdoutForProtocol(): Writable {
  const protocolWrite = process.stdout.write.bind(process.stdout) as (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    callback?: (error?: Error | null) => void,
  ) => boolean;
  process.stdout.write = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) =>
    (process.stderr.write as (...args: unknown[]) => boolean)(chunk, encodingOrCallback, callback)
  ) as typeof process.stdout.write;
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      protocolWrite(chunk, undefined, callback);
    },
  });
}

/** Session modes shown in the editor; the CLI posture is the default one. */
export function buildAcpModes(defaultMode: PermissionMode): AcpSessionModesConfig {
  const ids: PermissionMode[] = ['default', 'acceptEdits', 'plan'];
  if (!ids.includes(defaultMode)) ids.push(defaultMode);
  return {
    defaultModeId: defaultMode,
    availableModes: ids.map((id) => ({ id, ...MODE_LABELS[id] })),
  };
}

/** An explicit same-provider list; never infer credentials or endpoints from a model id. */
export function buildAcpModels(defaultModelId: string, configuredModels: string): AcpSessionModelsConfig {
  const ids = configuredModels.split(',').map((model) => model.trim());
  if (!defaultModelId.trim() || ids.some((id) => !id || /\s/.test(id))) {
    throw new Error('--models expects non-empty comma-separated model ids without whitespace');
  }
  return {
    defaultModelId,
    availableModels: [...new Set([defaultModelId, ...ids])].map((modelId) => ({ modelId, name: modelId })),
  };
}

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // src/commands/cli → repo root (also dist/commands/cli → package root).
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', '..', 'package.json'), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function registerAcpCommand(program: Command): void {
  program
    .command('acp')
    .description('Run Code Buddy as an ACP (Agent Client Protocol) agent over stdio for editor integration (Zed, JetBrains, Neovim)')
    .option('-m, --model <model>', 'Model to use (default: the configured model / provider default)')
    .option('--models <ids>', 'Comma-separated models offered to the editor (same provider and credentials; engine runner only)')
    .option('--permission-mode <mode>', `Initial permission posture: ${PERMISSION_MODES.join(', ')}`, 'default')
    .option('--max-tool-rounds <n>', 'Maximum tool rounds per prompt turn')
    .option('--runner <runner>', 'engine (full Code Buddy agent, default) or lite (bounded mini loop, client fs/* only)', 'engine')
    .action(async (opts: AcpCommandOptions) => {
      const protocolOutput = reserveStdoutForProtocol();

      const { logger } = await import('../../utils/logger.js');
      logger.setLevel('error'); // stderr stays readable in the editor's log panel

      const permissionMode = (opts.permissionMode ?? 'default') as PermissionMode;
      if (!PERMISSION_MODES.includes(permissionMode)) {
        process.stderr.write(`[acp] unknown --permission-mode "${opts.permissionMode}" (expected ${PERMISSION_MODES.join(', ')})\n`);
        process.exit(2);
      }
      const runnerKind = opts.runner ?? 'engine';
      if (runnerKind !== 'engine' && runnerKind !== 'lite') {
        process.stderr.write(`[acp] unknown --runner "${opts.runner}" (expected engine or lite)\n`);
        process.exit(2);
      }
      const maxToolRounds = opts.maxToolRounds !== undefined ? Number.parseInt(opts.maxToolRounds, 10) : undefined;
      if (maxToolRounds !== undefined && (!Number.isInteger(maxToolRounds) || maxToolRounds < 1)) {
        process.stderr.write(`[acp] invalid --max-tool-rounds "${opts.maxToolRounds}"\n`);
        process.exit(2);
      }

      // No implicit auto-approval under an editor: an inherited shell variable
      // must not silently answer the editor's permission prompts. The explicit
      // way is --permission-mode (or the mode selector in the editor).
      if (process.env.CODEBUDDY_AUTO_CONFIRM === 'true') {
        delete process.env.CODEBUDDY_AUTO_CONFIRM;
        process.stderr.write('[acp] CODEBUDDY_AUTO_CONFIRM ignored: permissions are asked in the editor (use --permission-mode to change the posture)\n');
      }

      const { AcpStdioServer } = await import('../../protocols/acp/acp-stdio-server.js');
      const { resolveCommandProvider } = await import('../llm-provider-resolution.js');
      const provider = resolveCommandProvider(opts.model ? { explicitModel: opts.model } : {});
      let sessionModels: AcpSessionModelsConfig | undefined;
      if (opts.models !== undefined) {
        if (!provider || runnerKind !== 'engine') {
          process.stderr.write('[acp] --models requires a configured provider and the engine runner\n');
          process.exit(2);
          return;
        }
        try {
          if (!provider.model) throw new Error('--models requires an initial model; provide --model');
          sessionModels = buildAcpModels(provider.model, opts.models);
        } catch (err) {
          process.stderr.write(`[acp] ${err instanceof Error ? err.message : String(err)}\n`);
          process.exit(2);
          return;
        }
      }

      let promptRunner: AcpPromptRunner;
      let disposeRunner: () => void = () => undefined;

      if (!provider) {
        promptRunner = async (ctx) => {
          ctx.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'No LLM provider is configured. Set a provider key (e.g. GROK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY), CODEBUDDY_PROVIDER=ollama for a local model, or run `buddy login`.',
            },
          });
          return { stopReason: 'refusal' };
        };
      } else if (runnerKind === 'lite') {
        const { CodeBuddyClient } = await import('../../codebuddy/client.js');
        const { createAcpAgenticRunner } = await import('../../protocols/acp/acp-agentic-runner.js');
        const client = new CodeBuddyClient(provider.apiKey, provider.model, provider.baseURL);
        promptRunner = createAcpAgenticRunner({
          chat: (messages, tools) => client.chat(messages, tools),
          ...(provider.model ? { model: provider.model } : {}),
          ...(maxToolRounds ? { maxRounds: maxToolRounds } : {}),
        });
      } else {
        const { ConfirmationService } = await import('../../utils/confirmation-service.js');
        const { getPermissionModeManager } = await import('../../security/permission-modes.js');
        const { createAcpConfirmationBridge } = await import('../../protocols/acp/acp-permission-bridge.js');
        const { createAcpEngineRunner } = await import('../../protocols/acp/acp-engine-runner.js');
        const { CodeBuddyAgent } = await import('../../agent/codebuddy-agent.js');
        const { getWorkspaceIsolation } = await import('../../workspace/workspace-isolation.js');
        const { UnifiedVfsRouter } = await import('../../services/vfs/unified-vfs-router.js');

        const confirmation = ConfirmationService.getInstance();
        confirmation.setInteractiveBridge(createAcpConfirmationBridge());
        const modes = getPermissionModeManager();

        const engineRunner = createAcpEngineRunner({
          createAgent: ({ cwd }) => new CodeBuddyAgent(
            provider.apiKey,
            provider.baseURL,
            provider.model,
            maxToolRounds,
            true,
            undefined,
            cwd,
          ),
          defaultPermissionMode: permissionMode,
          withPermissionMode: (mode, fn) => modes.withModeAsync(mode, fn),
          withApprovalContext: (contextId, fn) => confirmation.withApprovalContextAsync(contextId, fn),
          withWorkspaceRoot: (cwd, fn) => getWorkspaceIsolation().withWorkspaceRootAsync(cwd, fn),
          withClientFileSystem: (delegate, fn) => UnifiedVfsRouter.Instance.withTextFileDelegate(delegate, fn),
        });
        promptRunner = engineRunner;
        disposeRunner = () => engineRunner.dispose();
      }

      const server = new AcpStdioServer({
        promptRunner,
        output: protocolOutput,
        agentInfo: { name: 'code-buddy', title: 'Code Buddy', version: readPackageVersion() },
        ...(runnerKind === 'engine' && provider ? { modes: buildAcpModes(permissionMode) } : {}),
        ...(sessionModels ? { models: sessionModels } : {}),
      });
      server.start();
      process.stderr.write(`[acp] ready (runner=${provider ? runnerKind : 'none'}, provider=${provider?.providerLabel ?? 'none'}, model=${provider?.model ?? 'default'}, mode=${permissionMode})\n`);

      // Stay alive on stdin until the editor closes the pipe.
      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        server.stop();
        await server.whenIdle().catch(() => undefined);
        disposeRunner();
        process.exit(0);
      };
      process.stdin.on('end', () => void shutdown());
      process.stdin.on('close', () => void shutdown());
    });
}
