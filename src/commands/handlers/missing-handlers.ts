/**
 * Missing Handlers
 *
 * Implements the following slash command handlers:
 * - __CHANGE_MODEL__ - /model
 * - __CHANGE_MODE__ - /mode
 * - __CLEAR_CHAT__ - /clear
 * - __STATUS__ - /status
 * - __NEW__ - /new
 * - __COLAB__ - /colab
 * - __DIFF_CHECKPOINTS__ - /diff
 * - __FEATURES__ - /features
 * - __LIST_CHECKPOINTS__ - /checkpoints
 * - __RESTORE_CHECKPOINT__ - /restore
 */

import { UNKNOWN_MODEL_LIMITS } from '../../config/model-limits.js';
import path from 'node:path';
import type { CommandHandlerResult } from './branch-handlers.js';
import type { CheckpointManager } from '../../undo/checkpoint-manager.js';
import type { CheckpointManager as ToolCheckpointManager } from '../../checkpoints/checkpoint-manager.js';
import { handleColabCommand } from './colab-handler.js';
import { failureFlag } from '../slash-failure.js';
import { fallbackData } from '../../config/model-fallbacks.js';

// ============================================================================
// /model - Change Model
// ============================================================================

type SessionClient = Parameters<typeof import('../../config/session-model.js').sessionProvider>[0];

/** Saves the model for the provider in use. Returns why it is not saved, or what to say about its name. */
async function saveChosenModel(model: string, client: SessionClient): Promise<{ unsaved?: string; warning?: string }> {
  const { getSettingsManager } = await import('../../utils/settings-manager.js');
  const { sessionModelWarning, sessionProvider } = await import('../../config/session-model.js');
  const provider = sessionProvider(client);
  try {
    getSettingsManager().setCurrentModel(model, provider);
  } catch (error) {
    return { unsaved: `Could not save the preference: ${error instanceof Error ? error.message : String(error)}` };
  }
  // It belongs to xAI, and only a saved choice may change it.
  if (provider === 'grok') process.env.GROK_MODEL = model;
  const warning = sessionModelWarning(model, client);
  return warning ? { warning: `\nWarning: ${warning}` } : {};
}

export async function handleChangeModel(args: string[], activeModel?: string, client?: SessionClient): Promise<CommandHandlerResult> {
  const { getSupportedModels, getModelInfo } = await import('../../utils/model-utils.js');
  const { getSettingsManager } = await import('../../utils/settings-manager.js');

  const modelName = args[0];
  const settingsManager = getSettingsManager();

  // If no model specified, show current model and list available models
  if (!modelName || modelName === 'list') {
    const currentModel = activeModel ?? settingsManager.getCurrentModel();
    const supportedModels = getSupportedModels();

    // Group models by provider
    const modelsByProvider: Record<string, string[]> = {};
    for (const model of supportedModels) {
      const info = getModelInfo(model);
      const provider = info.provider || 'other';
      if (!modelsByProvider[provider]) {
        modelsByProvider[provider] = [];
      }
      modelsByProvider[provider].push(model);
    }

    const lines: string[] = [];
    lines.push('Model Settings');
    lines.push('='.repeat(50));
    lines.push('');
    lines.push(`Current Model: ${currentModel}`);
    lines.push('');
    lines.push('Available Models:');
    lines.push('');

    const providerEmojis: Record<string, string> = {
      xai: '(xAI)',
      anthropic: '(Anthropic)',
      google: '(Google)',
      lmstudio: '(LM Studio)',
      ollama: '(Ollama)',
      other: '(Other)',
    };

    for (const [provider, models] of Object.entries(modelsByProvider)) {
      lines.push(`  ${providerEmojis[provider] || provider}:`);
      for (const model of models) {
        const marker = model === currentModel ? ' *' : '';
        lines.push(`    - ${model}${marker}`);
      }
      lines.push('');
    }

    lines.push('Usage: /model <model-name> or /model auto');
    lines.push('');
    lines.push('Examples:');
    lines.push(`  /model ${fallbackData.modelExamples.legacy}`);
    lines.push(`  /model ${fallbackData.modelExamples.grok}`);
    lines.push(`  /model ${fallbackData.modelExamples.ollama} (requires GROK_BASE_URL for Ollama)`);
    lines.push('  /model auto          (enable automatic routing by task complexity)');
    lines.push('  /model auto off      (disable automatic routing)');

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

  // Handle "auto" mode — toggle automatic model routing by task complexity
  if (modelName.toLowerCase() === 'auto') {
    const { getModelRouter, ROUTING_MODELS } = await import('../../optimization/model-routing.js');
    const router = getModelRouter();
    const secondArg = args[1]?.toLowerCase();

    if (secondArg === 'off') {
      router.updateConfig({ enabled: false });
      return {
        handled: true,
...failureFlag(`Auto model routing disabled.

All requests will use the current model. Use /model <name> to switch manually.`),
        entry: {
          type: 'assistant',
          content: `Auto model routing disabled.

All requests will use the current model. Use /model <name> to switch manually.`,
          timestamp: new Date(),
        },
      };
    }

    // Enable auto routing
    router.updateConfig({ enabled: true });
    const config = router.getConfig();
    const content = `Auto model routing enabled.

Models will be selected automatically based on task complexity:
  simple          -> ${ROUTING_MODELS.mini} (fast, low cost)
  moderate        -> ${ROUTING_MODELS.standard} (balanced)
  complex         -> ${ROUTING_MODELS.standard} (standard reasoning)
  reasoning-heavy -> ${ROUTING_MODELS.reasoning} (extended reasoning)
  vision tasks    -> ${ROUTING_MODELS.vision}

Default Model: ${config.defaultModel}
Cost Sensitivity: ${config.costSensitivity}
Min Confidence: ${(config.minConfidence * 100).toFixed(0)}%

Use /model auto off to disable, or /model <name> to switch to a specific model.`;
    return {
      handled: true,
      ...failureFlag(content),
      entry: {
        type: 'assistant',
        content,
        timestamp: new Date(),
      },
    };
  }

  // The name is the user's: only a difference of case goes back to the listed one.
  const listed = getSupportedModels().find(model => model.toLowerCase() === modelName.toLowerCase());
  const targetModel = listed ?? modelName;
  const { unsaved, warning = '' } = await saveChosenModel(targetModel, client);
  let details = `

Note: This model is not in the supported list. It may work if:
- You have a custom GROK_BASE_URL set
- The model is available on your provider

Use /model list to see supported models.`;
  if (listed) {
    const modelInfo = getModelInfo(listed);
    details = `

Provider: ${modelInfo.provider}
Max Tokens: ${modelInfo.maxTokens.toLocaleString()}

The new model will be used for subsequent requests.`;
  }

  return {
    handled: true,
    ...(unsaved ? { failed: true as const } : {}),
    entry: {
      type: 'assistant',
      content: unsaved ?? `Model changed to: ${targetModel}${warning}${details}`,
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /mode - Change Agent Mode
// ============================================================================

export async function handleChangeMode(args: string[]): Promise<CommandHandlerResult> {
  const { getOperatingModeManager } = await import('../../agent/operating-modes.js');

  const modeManager = getOperatingModeManager();
  const targetMode = args[0]?.toLowerCase();

  // If no mode specified, show current mode and available modes
  if (!targetMode || targetMode === 'status') {
    const currentMode = modeManager.getMode();
    const availableModes = modeManager.getAvailableModes();

    const lines: string[] = [];
    lines.push('Agent Mode Settings');
    lines.push('='.repeat(50));
    lines.push('');
    lines.push(`Current: ${modeManager.formatModeStatus()}`);
    lines.push('');
    lines.push('Available Modes:');
    lines.push('');

    for (const mode of availableModes) {
      const marker = mode.mode === currentMode ? ' *' : '';
      lines.push(`  ${mode.name}${marker}`);
      lines.push(`    ${mode.description}`);
      lines.push('');
    }

    lines.push('Usage: /mode <mode-name>');
    lines.push('');
    lines.push('Shortcuts:');
    lines.push('  /mode plan     - Planning only, no changes');
    lines.push('  /mode ask      - Chat only, no tools');
    lines.push('  /mode fast     - Quick mode, lower cost');
    lines.push('  /mode balanced - Default balanced mode');
    lines.push('  /mode quality  - Best quality, thorough');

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

  // Validate mode
  const validModes = ['quality', 'balanced', 'fast', 'plan', 'ask', 'custom', 'code'];

  // Handle 'code' as an alias for 'balanced'
  const normalizedMode = targetMode === 'code' ? 'balanced' : targetMode;

  if (!validModes.includes(normalizedMode)) {
    return {
      handled: true,
...failureFlag(`Unknown mode: ${targetMode}

Valid modes: ${validModes.join(', ')}

Use /mode to see descriptions of each mode.`),
      entry: {
        type: 'assistant',
        content: `Unknown mode: ${targetMode}

Valid modes: ${validModes.join(', ')}

Use /mode to see descriptions of each mode.`,
        timestamp: new Date(),
      },
    };
  }

  // Set the mode
  modeManager.setMode(normalizedMode as 'quality' | 'balanced' | 'fast' | 'plan' | 'ask' | 'custom');

  const config = modeManager.getModeConfig();

  return {
    handled: true,
...failureFlag(`${modeManager.formatModeStatus()}

Tools: ${config.allowedTools === 'all' ? 'All enabled' : config.allowedTools === 'none' ? 'Disabled' : (config.allowedTools as string[]).join(', ')}
Max Tool Rounds: ${config.maxToolRounds}
Extended Thinking: ${config.enableExtendedThinking ? 'Enabled' : 'Disabled'}`),
    entry: {
      type: 'assistant',
      content: `${modeManager.formatModeStatus()}

Tools: ${config.allowedTools === 'all' ? 'All enabled' : config.allowedTools === 'none' ? 'Disabled' : (config.allowedTools as string[]).join(', ')}
Max Tool Rounds: ${config.maxToolRounds}
Extended Thinking: ${config.enableExtendedThinking ? 'Enabled' : 'Disabled'}`,
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /clear - Clear Chat History
// ============================================================================

export function handleClearChat(): CommandHandlerResult {
  // This returns a special marker that the chat interface should handle
  return {
    handled: true,
...failureFlag('Chat history cleared. Starting fresh conversation.'),
    entry: {
      type: 'assistant',
      content: 'Chat history cleared. Starting fresh conversation.',
      timestamp: new Date(),
    },
    // Special flag to indicate chat should be cleared
    prompt: '__CLEAR_HISTORY__',
  };
}

// ============================================================================
// /colab - AI Collaboration
// ============================================================================

export async function handleColab(args: string[]): Promise<CommandHandlerResult> {
  const result = await handleColabCommand(args);

  return {
    handled: true,
...failureFlag(result.output),
    entry: {
      type: 'assistant',
      content: result.output,
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /diff - Diff Between Checkpoints
// ============================================================================

export async function handleDiffCheckpoints(args: string[]): Promise<CommandHandlerResult> {
  return withCheckpointManager(manager => diffCheckpoints(args, manager));
}

async function diffCheckpoints(args: string[], checkpointManager: CheckpointManager): Promise<CommandHandlerResult> {
  const checkpoints = checkpointManager.getCheckpoints();

  if (checkpoints.length < 2) {
    return {
      handled: true,
...failureFlag(`Diff Checkpoints

Not enough checkpoints to compare. Need at least 2 checkpoints.
Current checkpoints: ${checkpoints.length}

Create checkpoints with file operations or use /checkpoints to see available ones.`),
      entry: {
        type: 'assistant',
        content: `Diff Checkpoints

Not enough checkpoints to compare. Need at least 2 checkpoints.
Current checkpoints: ${checkpoints.length}

Create checkpoints with file operations or use /checkpoints to see available ones.`,
        timestamp: new Date(),
      },
    };
  }

  let fromId: string;
  let toId: string;

  // checkpoints.length >= 2 is guaranteed by the guard above, so these
  // accesses are in bounds.
  const secondLast = checkpoints[checkpoints.length - 2];
  const last = checkpoints[checkpoints.length - 1];
  if (secondLast === undefined || last === undefined) {
    return {
      handled: true,
...failureFlag(`Diff Checkpoints

Not enough checkpoints to compare. Need at least 2 checkpoints.
Current checkpoints: ${checkpoints.length}

Create checkpoints with file operations or use /checkpoints to see available ones.`),
      entry: {
        type: 'assistant',
        content: `Diff Checkpoints

Not enough checkpoints to compare. Need at least 2 checkpoints.
Current checkpoints: ${checkpoints.length}

Create checkpoints with file operations or use /checkpoints to see available ones.`,
        timestamp: new Date(),
      },
    };
  }

  if (args[0] === 'last' || args.length === 0) {
    // Compare last two checkpoints
    fromId = secondLast.id;
    toId = last.id;
  } else if (args.length === 1) {
    // Compare specified checkpoint with current
    fromId = args[0] ?? last.id;
    toId = last.id;
  } else {
    // Compare two specified checkpoints
    fromId = args[0] ?? last.id;
    toId = args[1] ?? last.id;
  }

  try {
    const changes = await checkpointManager.getDiff(fromId, toId);

    if (changes.length === 0) {
      return {
        handled: true,
...failureFlag(`Diff: ${fromId} -> ${toId}

No differences found between these checkpoints.`),
        entry: {
          type: 'assistant',
          content: `Diff: ${fromId} -> ${toId}

No differences found between these checkpoints.`,
          timestamp: new Date(),
        },
      };
    }

    const lines: string[] = [];
    lines.push('Checkpoint Diff');
    lines.push('='.repeat(50));
    lines.push(`From: ${fromId}`);
    lines.push(`To: ${toId}`);
    lines.push('');

    for (const change of changes) {
      const icon = change.type === 'created' ? '+' : change.type === 'deleted' ? '-' : '~';
      lines.push(`[${icon}] ${change.path} (${change.type})`);

      if (change.diff) {
        lines.push('');
        // Show first few lines of diff
        const diffLines = change.diff.split('\n').slice(0, 10);
        lines.push(diffLines.join('\n'));
        if (change.diff.split('\n').length > 10) {
          lines.push('  ... (diff truncated)');
        }
        lines.push('');
      }
    }

    lines.push('');
    lines.push(`Total changes: ${changes.length} files`);

    return {
      handled: true,
...failureFlag(lines.join('\n')),
      entry: {
        type: 'assistant',
        content: lines.join('\n'),
        timestamp: new Date(),
      },
    };
  } catch (error) {
    return {
      handled: true,
...failureFlag(`Error comparing checkpoints: ${error instanceof Error ? error.message : String(error)}

Use /checkpoints to see available checkpoint IDs.`),
      entry: {
        type: 'assistant',
        content: `Error comparing checkpoints: ${error instanceof Error ? error.message : String(error)}

Use /checkpoints to see available checkpoint IDs.`,
        timestamp: new Date(),
      },
    };
  }
}

// ============================================================================
// /features - Show Research-Based Features
// ============================================================================

export function handleFeatures(): CommandHandlerResult {
  const features = `
Research-Based Features in Code Buddy
════════════════════════════════════════════════════════════════════

Based on extensive analysis of AI coding assistants, Code Buddy implements
the following research-backed features:

CONTEXT MANAGEMENT
  - RAG-based code retrieval (codebase indexing)
  - Semantic code search with embeddings
  - Repository structure mapping
  - Dynamic context window management
  - Token usage optimization

AGENTIC CAPABILITIES
  - Iterative tool execution (up to 30 rounds)
  - Self-healing error correction
  - Multi-step planning and execution
  - Parallel tool calls for performance
  - Tree-of-thought reasoning

CHECKPOINT & UNDO SYSTEM
  - Automatic checkpoints before changes
  - File state snapshots
  - Undo/redo operations
  - Diff viewing between checkpoints

SECURITY & SAFETY
  - Three-tier security modes (suggest/auto-edit/full-auto)
  - Dangerous command detection
  - Path traversal prevention
  - API key protection
  - Audit logging

PERFORMANCE OPTIMIZATIONS
  - Lazy loading of heavy modules
  - Response caching
  - Prompt caching (up to 90% cost reduction)
  - Model routing for cost optimization
  - Streaming responses

DEVELOPER EXPERIENCE
  - Multiple operating modes (plan/code/ask)
  - Custom slash commands
  - Conversation branching
  - Session persistence
  - Export to multiple formats

MULTI-MODEL SUPPORT
  - xAI Grok models
  - Anthropic Claude (via custom URL)
  - Google Gemini (via custom URL)
  - Local LLMs via LM Studio/Ollama

AI COLLABORATION
  - Multi-AI handoff workflow
  - Task tracking system
  - Work logging
  - COLAB.md documentation

Use /help to see all available commands.
`.trim();

  return {
    handled: true,
...failureFlag(features),
    entry: {
      type: 'assistant',
      content: features,
      timestamp: new Date(),
    },
  };
}

// ============================================================================
// /checkpoints - List All Checkpoints
// ============================================================================

export async function handleListCheckpoints(args: string[]): Promise<CommandHandlerResult> {
  return withCheckpointManager((manager, tools) => listCheckpoints(args, manager, tools));
}

/** These commands own a short-lived manager, not an automatic snapshot service. */
async function withCheckpointManager(
  command: (manager: CheckpointManager, tools: ToolCheckpointManager) => Promise<CommandHandlerResult>,
): Promise<CommandHandlerResult> {
  const { getCheckpointManager } = await import('../../checkpoints/checkpoint-manager.js');
  const { createCheckpointManager } = await import('../../undo/checkpoint-manager.js');
  const manager = createCheckpointManager(process.cwd(), { autoCheckpoint: false });
  try {
    await manager.waitUntilReady();
    return await command(manager, getCheckpointManager());
  } finally {
    manager.dispose();
  }
}

function availableCheckpoints(checkpointManager: CheckpointManager, toolManager: ToolCheckpointManager) {
  const cwd = path.resolve(process.cwd());
  const manual = checkpointManager.getCheckpoints().map(checkpoint => ({ ...checkpoint, kind: 'persistent' as const }));
  const automatic = toolManager.getCheckpoints()
    .filter(checkpoint => path.resolve(checkpoint.workingDirectory) === cwd)
    .map(checkpoint => ({
      ...checkpoint,
      kind: 'tool' as const,
      name: checkpoint.description,
      tags: [],
      metadata: { automatic: true, operation: 'tool edit' },
    }));
  return [...manual, ...automatic].sort((a, b) => +a.timestamp - +b.timestamp);
}

async function listCheckpoints(
  args: string[], checkpointManager: CheckpointManager, toolManager: ToolCheckpointManager,
): Promise<CommandHandlerResult> {
  if (args[0] === 'create') {
    const name = args.slice(1).join(' ').trim();
    if (!name) return { handled: true, ...failureFlag('Usage: /checkpoint create <name>'), entry: { type: 'assistant', content: 'Usage: /checkpoint create <name>', timestamp: new Date() } };
    try {
      const checkpoint = await checkpointManager.createCheckpoint({ name, operation: 'manual', automatic: false });
      return { handled: true, entry: { type: 'assistant', content: `Checkpoint created: ${checkpoint.name} (${checkpoint.id})\nFiles: ${checkpoint.files.length}`, timestamp: new Date() } };
    } catch (error) {
      const content = `Failed to create checkpoint: ${error instanceof Error ? error.message : String(error)}`;
      return { handled: true, ...failureFlag(content), entry: { type: 'assistant', content, timestamp: new Date() } };
    }
  }
  const checkpoints = availableCheckpoints(checkpointManager, toolManager);
  const currentCheckpoint = checkpointManager.getCurrentCheckpoint();

  if (checkpoints.length === 0) {
    return {
      handled: true,
...failureFlag(`Checkpoints

No checkpoints found.

Checkpoints are created automatically when you:
- Edit files
- Run potentially destructive commands
- Use /checkpoint create <name>

Use /restore to restore to a previous state.`),
      entry: {
        type: 'assistant',
        content: `Checkpoints

No checkpoints found.

Checkpoints are created automatically when you:
- Edit files
- Run potentially destructive commands
- Use /checkpoint create <name>

Use /restore to restore to a previous state.`,
        timestamp: new Date(),
      },
    };
  }

  const lines: string[] = [];
  lines.push('Checkpoints');
  lines.push('='.repeat(60));
  const canUndo = checkpoints.some(checkpoint => checkpoint.kind === 'tool') || checkpointManager.canUndo();
  lines.push(`Total: ${checkpoints.length} | Can Undo: ${canUndo ? 'Yes' : 'No'} | Can Redo: ${checkpointManager.canRedo() ? 'Yes' : 'No'}`);
  lines.push('');

  // Show checkpoints in reverse order (most recent first)
  const recentCheckpoints = [...checkpoints].reverse().slice(0, 20);

  for (const checkpoint of recentCheckpoints) {
    const isCurrent = currentCheckpoint?.id === checkpoint.id;
    const marker = isCurrent ? ' ->' : '   ';
    const autoIcon = checkpoint.metadata.automatic ? '(auto)' : '(manual)';
    const date = new Date(checkpoint.timestamp);
    const dateStr = date.toLocaleString();

    lines.push(`${marker} [${checkpoint.id}] ${checkpoint.name} ${autoIcon}`);
    lines.push(`       ${dateStr} | ${checkpoint.files.length} files | ${checkpoint.metadata.operation}`);

    if (checkpoint.tags.length > 0) {
      lines.push(`       Tags: ${checkpoint.tags.join(', ')}`);
    }
    lines.push('');
  }

  if (checkpoints.length > 20) {
    lines.push(`... and ${checkpoints.length - 20} more checkpoints`);
    lines.push('');
  }

  lines.push('Commands:');
  lines.push('  /restore <id>     - Restore to a checkpoint');
  lines.push('  /diff <id1> <id2> - Compare checkpoints');
  lines.push('  /undo             - Undo last change');
  lines.push('  /redo             - Redo undone change');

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
// /restore - Restore Checkpoint
// ============================================================================

export async function handleRestoreCheckpoint(args: string[]): Promise<CommandHandlerResult> {
  return withCheckpointManager((manager, tools) => restoreCheckpoint(args, manager, tools));
}

async function restoreCheckpoint(
  args: string[], checkpointManager: CheckpointManager, toolManager: ToolCheckpointManager,
): Promise<CommandHandlerResult> {
  const checkpoints = availableCheckpoints(checkpointManager, toolManager);

  if (checkpoints.length === 0) {
    return {
      handled: true,
...failureFlag(`No checkpoints available to restore.

Create checkpoints by making file changes or running /checkpoint create <name>.`),
      entry: {
        type: 'assistant',
        content: `No checkpoints available to restore.

Create checkpoints by making file changes or running /checkpoint create <name>.`,
        timestamp: new Date(),
      },
    };
  }

  const checkpointIdOrNumber = args[0];

  // If no argument, show recent checkpoints and prompt
  if (!checkpointIdOrNumber) {
    const recent = checkpoints.slice(-5).reverse();
    const lines: string[] = [];
    lines.push('Restore Checkpoint');
    lines.push('='.repeat(50));
    lines.push('');
    lines.push('Recent checkpoints:');
    lines.push('');

    for (const [i, cp] of recent.entries()) {
      const date = new Date(cp.timestamp);
      lines.push(`  [${i + 1}] ${cp.id} - ${cp.name}`);
      lines.push(`      ${date.toLocaleString()} | ${cp.files.length} files`);
    }

    lines.push('');
    lines.push('Usage:');
    lines.push('  /restore <id>     - Restore by checkpoint ID');
    lines.push('  /restore 1        - Restore to most recent checkpoint');
    lines.push('  /undo             - Quick undo (same as /restore to previous)');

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

  // Find checkpoint by ID or number
  let targetCheckpoint;

  const numberMatch = checkpointIdOrNumber.match(/^\d+$/);
  if (numberMatch) {
    const index = parseInt(numberMatch[0], 10) - 1;
    const recent = checkpoints.slice(-5).reverse();
    targetCheckpoint = recent[index];
  } else {
    targetCheckpoint = checkpoints.find(cp =>
      cp.id === checkpointIdOrNumber ||
      cp.id.startsWith(checkpointIdOrNumber)
    );
  }

  if (!targetCheckpoint) {
    return {
      handled: true,
...failureFlag(`Checkpoint not found: ${checkpointIdOrNumber}

Use /checkpoints to see available checkpoints.`),
      entry: {
        type: 'assistant',
        content: `Checkpoint not found: ${checkpointIdOrNumber}

Use /checkpoints to see available checkpoints.`,
        timestamp: new Date(),
      },
    };
  }

  try {
    const result = targetCheckpoint.kind === 'tool'
      ? restoreToolCheckpoint(toolManager, targetCheckpoint.id)
      : await checkpointManager.restoreCheckpoint(targetCheckpoint, 'restore');
    const { describeConflictReason } = await import('../../checkpoints/agent-write-ledger.js');

    const lines: string[] = [];
    if (result.conflicts.length > 0) {
      lines.push('Restore rejected: conflict with external changes');
    } else if (!result.success) {
      lines.push('Restore failed: completed with errors');
    } else {
      lines.push('Checkpoint Restored');
    }
    lines.push('='.repeat(50));
    lines.push('');
    lines.push(`Checkpoint: ${targetCheckpoint.name} (${targetCheckpoint.id})`);
    if (result.safetyCheckpoint) {
      lines.push(`Safety checkpoint: ${result.safetyCheckpoint.name} (${result.safetyCheckpoint.id})`);
    } else if (result.safetyCheckpointId) {
      lines.push(`Safety checkpoint: ${result.safetyCheckpointId}`);
    }
    lines.push(`Files restored: ${result.restoredFiles.length}`);
    if (result.conflicts.length > 0) {
      lines.push(`Conflicts preserved: ${result.conflicts.length}`);
    }
    lines.push('');

    if (result.restoredFiles.length > 0) {
      lines.push('Restored files:');
      for (const file of result.restoredFiles.slice(0, 10)) {
        lines.push(`  - ${file}`);
      }
      if (result.restoredFiles.length > 10) {
        lines.push(`  ... and ${result.restoredFiles.length - 10} more`);
      }
    }

    if (result.conflicts.length > 0) {
      if (result.restoredFiles.length > 0) lines.push('');
      lines.push('Conflicting files (preserved untouched):');
      for (const conflict of result.conflicts) {
        lines.push(`  - ${conflict.relativePath} (${describeConflictReason(conflict.reason)})`);
      }
    }

    if (result.errors.length > 0) {
      lines.push('');
      lines.push('Errors:');
      for (const error of result.errors) {
        lines.push(`  - ${typeof error === 'string' ? error : `${error.path}: ${error.error}`}`);
      }
    }

    lines.push('');
    if (result.conflicts.length > 0) {
      lines.push('External modifications were preserved; inspect the safety checkpoint if needed.');
    } else if (checkpointManager.canRedo()) {
      lines.push('Use /redo to undo this restore if needed.');
    } else if (result.safetyCheckpoint) {
      lines.push(`Use /restore ${result.safetyCheckpoint.id} to undo this restore if needed.`);
    } else {
      lines.push('Use /redo to undo this restore if needed.');
    }

    const content = lines.join('\n');
    return {
      handled: true,
      ...failureFlag(content),
      ...(result.success ? {} : { failed: true }),
      entry: {
        type: 'assistant',
        content,
        timestamp: new Date(),
      },
    };
  } catch (error) {
    return {
      handled: true,
...failureFlag(`Failed to restore checkpoint: ${error instanceof Error ? error.message : String(error)}`),
      entry: {
        type: 'assistant',
        content: `Failed to restore checkpoint: ${error instanceof Error ? error.message : String(error)}`,
        timestamp: new Date(),
      },
    };
  }
}

// ============================================================================
// /init - Initialize Code Buddy Project
// ============================================================================

export async function handleInitGrok(args: string[] = []): Promise<CommandHandlerResult> {
  try {
    const fast = args.some((a) => a === '--fast' || a === '-f');
    const { initCodeBuddyProject, formatInitResult, buildInitPrompt } = await import('../../utils/init-project.js');

    // Deterministic scaffolding first (.codebuddy plumbing + template files,
    // skip-if-exists). This always runs, so the config + a baseline AGENTS.md exist.
    const initResult = await initCodeBuddyProject();

    if (fast) {
      // --fast: deterministic template only (the legacy behavior).
      return {
        handled: true,
...failureFlag(formatInitResult(initResult)),
        entry: { type: 'assistant', content: formatInitResult(initResult), timestamp: new Date() },
      };
    }

    // Default: hand off to the agent to read the code and write a tailored
    // AGENTS.md, grounded on the RepoProfiler's verified facts.
    let contextPack = '';
    try {
      const { getRepoProfiler } = await import('../../agent/repo-profiler.js');
      const profile = await getRepoProfiler().getProfile();
      contextPack = profile.contextPack ?? '';
    } catch {
      /* profiler optional — the prompt still works without the facts block */
    }

    return {
      handled: true,
...failureFlag(`${formatInitResult(initResult)}\n\nNow analyzing the repository to write a tailored \`AGENTS.md\`… (run \`/init --fast\` for the deterministic template only)`),
      entry: {
        type: 'assistant',
        content: `${formatInitResult(initResult)}\n\nNow analyzing the repository to write a tailored \`AGENTS.md\`… (run \`/init --fast\` for the deterministic template only)`,
        timestamp: new Date(),
      },
      passToAI: true,
      prompt: buildInitPrompt(contextPack),
    };
  } catch (error) {
    return {
      handled: true,
...failureFlag(`Error initializing project: ${error instanceof Error ? error.message : String(error)}`),
      entry: {
        type: 'assistant',
        content: `Error initializing project: ${error instanceof Error ? error.message : String(error)}`,
        timestamp: new Date(),
      },
    };
  }
}

// ============================================================================
// /reinit - Re-initialize Code Buddy Project from scratch
// ============================================================================

export async function handleReinitGrok(): Promise<CommandHandlerResult> {
  try {
    const fs = await import('fs');
    const path = await import('path');
    const cwd = process.cwd();
    const codebuddyDir = path.default.join(cwd, '.codebuddy');

    // Preserve files the user likely wants to keep
    const preserveFiles = ['settings.json', 'settings.local.json', 'hooks.json', 'rules'];
    const preserved: string[] = [];
    const backups = new Map<string, string>();

    // Backup preserved files
    for (const name of preserveFiles) {
      const filePath = path.default.join(codebuddyDir, name);
      if (fs.default.existsSync(filePath)) {
        const stat = fs.default.statSync(filePath);
        if (stat.isFile()) {
          backups.set(name, fs.default.readFileSync(filePath, 'utf-8'));
          preserved.push(name);
        } else if (stat.isDirectory()) {
          // Skip directory backup — will survive the selective delete
          preserved.push(name + '/');
        }
      }
    }

    // Delete .codebuddy contents (except preserved dirs)
    if (fs.default.existsSync(codebuddyDir)) {
      const entries = fs.default.readdirSync(codebuddyDir);
      for (const entry of entries) {
        if (preserveFiles.includes(entry)) continue;
        const entryPath = path.default.join(codebuddyDir, entry);
        fs.default.rmSync(entryPath, { recursive: true, force: true });
      }
    }

    // Run fresh init with force
    const { initCodeBuddyProject, formatInitResult } = await import('../../utils/init-project.js');
    const initResult = await initCodeBuddyProject(cwd, { force: true });

    // Restore preserved files
    for (const [name, content] of backups) {
      const filePath = path.default.join(codebuddyDir, name);
      fs.default.writeFileSync(filePath, content);
    }

    const output = [
      '♻️ Re-initialized Code Buddy project from scratch.',
      '',
      formatInitResult(initResult),
      '',
      preserved.length > 0
        ? `Preserved: ${preserved.join(', ')}`
        : '',
    ].filter(Boolean).join('\n');

    return {
      handled: true,
...failureFlag(output),
      entry: { type: 'assistant', content: output, timestamp: new Date() },
    };
  } catch (error) {
    return {
      handled: true,
...failureFlag(`Error re-initializing: ${error instanceof Error ? error.message : String(error)}`),
      entry: {
        type: 'assistant',
        content: `Error re-initializing: ${error instanceof Error ? error.message : String(error)}`,
        timestamp: new Date(),
      },
    };
  }
}

// ============================================================================
// /status - Show key configuration info at a glance
// ============================================================================

/**
 * Render a relative-time string for the /status memory section.
 * Local helper kept private to this module — mirrors `formatTimeAgo` in
 * memory-handlers.ts but with the shorter formatting style appropriate
 * for a tight one-line dashboard cell.
 */
function formatStatusTimeAgo(date: Date, now: Date = new Date()): string {
  const diffMs = now.getTime() - date.getTime();
  const sec = Math.max(0, Math.floor(diffMs / 1000));
  if (sec < 30) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

export async function handleStatus(activeModel?: string): Promise<CommandHandlerResult> {
  const lines: string[] = [];
  lines.push('Status Dashboard');
  lines.push('='.repeat(50));
  lines.push('');

  // Current model
  const currentModel = activeModel ?? (await import('../../utils/settings-manager.js')).getSettingsManager().getCurrentModel();
  lines.push(`  Model:           ${currentModel}`);

  try {
    const { getThemeManager } = await import('../../themes/theme-manager.js');
    const theme = getThemeManager().getCurrentTheme();
    lines.push(`  Theme:           ${theme.name} (${theme.id})`);
  } catch (_err) {
    lines.push('  Theme:           unknown');
  }

  // Agent mode
  try {
    const { getOperatingModeManager } = await import('../../agent/operating-modes.js');
    const modeManager = getOperatingModeManager();
    lines.push(`  Agent Mode:      ${modeManager.formatModeStatus()}`);
  } catch (_err) {
    lines.push('  Agent Mode:      unknown');
  }

  // Session cost
  try {
    const { getCostTracker } = await import('../../utils/cost-tracker.js');
    const tracker = getCostTracker();
    const report = tracker.getReport();
    const limit = parseFloat(process.env.MAX_COST || '10');
    lines.push(`  Session Cost:    $${report.sessionCost.toFixed(4)} / $${limit.toFixed(2)}`);
  } catch (_err) {
    const maxCost = process.env.MAX_COST || '10';
    lines.push(`  Session Cost:    $0.0000 / $${parseFloat(maxCost).toFixed(2)}`);
  }

  // Context window usage
  try {
    const { getModelToolConfig } = await import('../../config/model-tools.js');
    const config = getModelToolConfig(currentModel);
    const contextWindow = config.contextWindow || UNKNOWN_MODEL_LIMITS.contextWindow;
    lines.push(`  Context Window:  ${contextWindow.toLocaleString()} tokens max`);
  } catch (_err) {
    lines.push('  Context Window:  unknown');
  }

  // Active persona
  try {
    const { getPersonaManager } = await import('../../personas/persona-manager.js');
    const personaManager = getPersonaManager();
    const active = personaManager.getActivePersona();
    lines.push(`  Persona:         ${active ? active.name : 'default'}`);
  } catch (_err) {
    lines.push('  Persona:         default');
  }

  // YOLO mode
  const yoloEnv = process.env.YOLO_MODE === 'true';
  try {
    const { getAutonomyManager } = await import('../../utils/autonomy-manager.js');
    const autonomyManager = getAutonomyManager();
    const level = autonomyManager.getLevel();
    const isYolo = autonomyManager.isYOLOEnabled();
    lines.push(`  YOLO Mode:       ${isYolo ? 'ON' : 'OFF'}${!isYolo && yoloEnv ? ' (YOLO_MODE ignored; run /yolo on)' : ''}`);
    lines.push(`  Autonomy:        ${level}`);
  } catch (_err) {
    lines.push(`  YOLO Mode:       ${yoloEnv ? 'OFF (YOLO_MODE ignored; run /yolo on)' : 'OFF'}`);
  }

  // Persistent memory (project + user counts + last update)
  // Surfaces the auto-memory writeback shipped in a2a4f72 — the user can
  // see at a glance whether the LLM is persisting facts across sessions
  // without having to type `/memory recent`.
  try {
    const { getMemoryManager } = await import('../../memory/persistent-memory.js');
    const mm = getMemoryManager();
    const stats = mm.getStats();
    const recent = mm.getRecentMemories(1);
    const mostRecent = recent[0];
    const lastUpdate = mostRecent
      ? formatStatusTimeAgo(mostRecent.updatedAt)
      : 'never';
    lines.push(`  Memory:          ${stats.project} project • ${stats.user} user • last update: ${lastUpdate}`);
  } catch (_err) {
    // Memory manager not initialized yet — silent skip, status still useful.
  }

  lines.push('');
  lines.push('Use /config for detailed configuration.');
  lines.push('Use /cost for cost breakdown.');
  lines.push('Use /memory recent for the last persisted entries.');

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
// /new - Clear conversation and optionally switch model
// ============================================================================

export async function handleNew(args: string[], client?: SessionClient): Promise<CommandHandlerResult> {
  const modelArg = args[0];

  // If a model was specified, attempt to switch to it
  if (modelArg) {
    const { unsaved, warning = '' } = await saveChosenModel(modelArg, client);
    const content = `New conversation started with model: ${modelArg}\nChat history cleared.${warning}${unsaved ? `\n${unsaved}` : ''}`;

    return {
      handled: true,
      ...(unsaved ? { failed: true as const } : {}),
      entry: { type: 'assistant', content, timestamp: new Date() },
      // Signal the chat interface to clear history
      prompt: '__CLEAR_HISTORY__',
    };
  }

  return {
    handled: true,
...failureFlag('New conversation started. Chat history cleared.'),
    entry: {
      type: 'assistant',
      content: 'New conversation started. Chat history cleared.',
      timestamp: new Date(),
    },
    // Signal the chat interface to clear history
    prompt: '__CLEAR_HISTORY__',
  };
}

function restoreToolCheckpoint(toolManager: ToolCheckpointManager, id: string) {
  const result = toolManager.rewindTo(id, { operationLabel: 'restore' });
  return {
    success: result.success,
    restoredFiles: result.restored.map(file => path.relative(process.cwd(), file)),
    errors: result.errors,
    conflicts: result.conflicts ?? [],
    safetyCheckpointId: result.safetyCheckpointId,
    safetyCheckpoint: result.safetyCheckpoint && {
      name: result.safetyCheckpoint.description,
      id: result.safetyCheckpoint.id,
    },
  };
}
