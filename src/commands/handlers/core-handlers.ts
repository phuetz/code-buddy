import { isPermissionBypassDisabled } from '../../config/managed-settings.js';
import { ChatEntry } from "../../agent/codebuddy-agent.js";
import { getAutonomyManager, SAFE_MODE_PATHS, type AutonomyLevel } from "../../utils/autonomy-manager.js";
import { getSlashCommandManager } from "../slash-commands.js";
import { getSkillManager } from "../../skills/skill-manager.js";
import { getConversationExporter } from "../../utils/conversation-export.js";
import { failureFlag } from '../slash-failure.js';
import { fallbackData } from '../../config/model-fallbacks.js';
import type { LlmEndpoint } from '../../providers/auxiliary-llm.js';

export interface CommandHandlerResult {
  handled: boolean;
  failed?: boolean;
  entry?: ChatEntry;
  passToAI?: boolean;
  prompt?: string;
}

/**
 * Help - Show available commands (dynamically from SlashCommandManager)
 */
export async function handleHelp(args: string[] = []): Promise<CommandHandlerResult> {
  const slashManager = getSlashCommandManager();
  const allCommands = slashManager.getAllCommands();

  // Group commands by category
  const coreCmds: typeof allCommands = [];
  const codeDevCmds: typeof allCommands = [];
  const gitCmds: typeof allCommands = [];
  const contextMemoryCmds: typeof allCommands = [];
  const sessionExportCmds: typeof allCommands = [];
  const settingsUiCmds: typeof allCommands = [];
  const advancedCmds: typeof allCommands = [];

  const categories: Record<string, typeof allCommands> = {
    'Core': coreCmds,
    'Code & Development': codeDevCmds,
    'Git & Version Control': gitCmds,
    'Context & Memory': contextMemoryCmds,
    'Session & Export': sessionExportCmds,
    'Settings & UI': settingsUiCmds,
    'Advanced': advancedCmds,
  };

  // Categorize commands
  for (const cmd of allCommands) {
    const name = cmd.name.toLowerCase();
    if (['help', 'clear', 'exit', 'model', 'mode', 'doctor'].includes(name)) {
      coreCmds.push(cmd);
    } else if (['review', 'test', 'lint', 'explain', 'refactor', 'debug', 'docs', 'generate-tests', 'ai-test', 'guardian'].includes(name)) {
      codeDevCmds.push(cmd);
    } else if (['commit', 'checkpoints', 'restore', 'undo', 'diff', 'branches', 'fork', 'checkout', 'merge'].includes(name)) {
      gitCmds.push(cmd);
    } else if (['memory', 'remember', 'context', 'add', 'workspace', 'scan-todos', 'address-todo'].includes(name)) {
      contextMemoryCmds.push(cmd);
    } else if (['save', 'export', 'cache', 'cost', 'resume'].includes(name)) {
      sessionExportCmds.push(cmd);
    } else if (['theme', 'avatar', 'voice', 'speak', 'tts', 'security', 'autonomy', 'dry-run'].includes(name)) {
      settingsUiCmds.push(cmd);
    } else {
      advancedCmds.push(cmd);
    }
  }

  // Default page: one terminal screen. The full list (~250 lines with every
  // option) was taller than the terminal, and Ink then lost the following
  // input; it stays available under `/help all`.
  if (args[0]?.toLowerCase() !== 'all') {
    const byName = new Map(allCommands.map((cmd) => [cmd.name.toLowerCase(), cmd]));
    const essentials = ['help', 'undo', 'save', 'resume', 'clear', 'model', 'mode', 'compact', 'plan', 'doctor', 'exit']
      .map((name) => byName.get(name))
      .filter((cmd): cmd is NonNullable<typeof cmd> => cmd !== undefined);
    const compact: string[] = ['📚 CODE BUDDY COMMANDS — essentials', ''];
    compact.push(`  ${'/help all'.padEnd(16)} every command with its options (${allCommands.length})`);
    for (const cmd of essentials) {
      if (cmd.name === 'help') continue;
      compact.push(`  ${`/${cmd.name}`.padEnd(16)} ${cmd.description.split(/[.(]/)[0]!.trim().slice(0, 70)}`);
    }
    compact.push('');
    for (const [category, cmds] of Object.entries(categories)) {
      if (cmds.length === 0) continue;
      const names = cmds.map((cmd) => `/${cmd.name}`).join(' ');
      const label = `  ${category} (${cmds.length}): `;
      compact.push(label + (label.length + names.length > 110 ? `${names.slice(0, 107 - label.length)}…` : names));
    }
    compact.push('');
    compact.push('  Tip: Type naturally to chat with the AI · Ctrl+C to cancel, "exit" to quit');
    const text = compact.join('\n');
    return {
      handled: true,
      ...failureFlag(text),
      entry: { type: 'assistant', content: text, timestamp: new Date() },
    };
  }

  // Build help text
  const lines: string[] = [];
  lines.push('╔══════════════════════════════════════════════════════════════════╗');
  lines.push('║                      📚 CODE BUDDY COMMANDS                        ║');
  lines.push('╚══════════════════════════════════════════════════════════════════╝');
  lines.push('');

  for (const [category, cmds] of Object.entries(categories)) {
    if (cmds.length === 0) continue;

    lines.push(`── ${category} ${'─'.repeat(50 - category.length)}`);
    lines.push('');

    for (const cmd of cmds) {
      // Build command signature with parameters
      let signature = `/${cmd.name}`;
      if (cmd.arguments && cmd.arguments.length > 0) {
        const params = cmd.arguments.map(arg =>
          arg.required ? `<${arg.name}>` : `[${arg.name}]`
        ).join(' ');
        signature += ` ${params}`;
      }

      lines.push(`  ${signature}`);
      lines.push(`      ${cmd.description}`);

      // Show parameter details if any
      if (cmd.arguments && cmd.arguments.length > 0) {
        for (const arg of cmd.arguments) {
          const reqText = arg.required ? '(required)' : '(optional)';
          lines.push(`      • ${arg.name}: ${arg.description} ${reqText}`);
        }
      }
      lines.push('');
    }
  }

  lines.push('─────────────────────────────────────────────────────────────────');
  lines.push('  Tip: Type naturally to chat with the AI');
  lines.push('  Use Ctrl+C to cancel, "exit" to quit');
  lines.push('─────────────────────────────────────────────────────────────────');

  return {
    handled: true,
...failureFlag(lines.join('\n')),
    entry: {
      type: "assistant",
      content: lines.join('\n'),
      timestamp: new Date(),
    },
  };
}

function bypassRefusal(): CommandHandlerResult {
  return {
    handled: true, failed: true,
    entry: { type: 'assistant', content: 'Permission bypass refused by managed policy.', timestamp: new Date() },
  };
}

/**
 * YOLO Mode - Full auto-execution with guardrails
 */
export function handleYoloMode(args: string[]): CommandHandlerResult {
  const autonomyManager = getAutonomyManager();
  const action = args[0]?.toLowerCase();

  let content: string;

  if (action && ['on', 'safe', 'resume'].includes(action) && isPermissionBypassDisabled()) {
    return bypassRefusal();
  }
  switch (action) {
    case "on":
      autonomyManager.enableYOLO(false);
      autonomyManager.updateYOLOConfig({
        maxAutoEdits: 50,
        maxAutoCommands: 100,
      });
      content = `YOLO MODE: ENABLED

Auto-approval is ON for all operations
Guardrails: 50 auto-edits, 100 commands per session, $100 cost cap

Use /yolo off to disable, /yolo safe for restricted mode`;
      break;

    case "safe": {
      autonomyManager.enableYOLO(true);
      autonomyManager.updateYOLOConfig({
        maxAutoEdits: 20,
        maxAutoCommands: 30,
        allowedPaths: [...SAFE_MODE_PATHS],
      });
      content = `YOLO MODE: SAFE

Auto-approval ON with restrictions:
   - Max 20 edits, 30 commands
   - Allowed paths: ${SAFE_MODE_PATHS.slice(0, 6).join(', ')} and ${SAFE_MODE_PATHS.length - 6} more

Use /yolo on for full mode, /yolo off to disable`;
      break;
    }

    case "off":
      autonomyManager.disableYOLO();
      content = `YOLO MODE: DISABLED

Manual approval is now required for operations.`;
      break;

    case "allow":
      if (args[1]) {
        const result = autonomyManager.addToYOLOAllowList(args[1]);
        content = result.success
          ? `Added "${args[1]}" to YOLO allowed commands`
          : `Failed: ${result.error}`;
      } else {
        content = `Usage: /yolo allow <command>`;
      }
      break;

    case "deny":
      if (args[1]) {
        const result = autonomyManager.addToYOLODenyList(args[1]);
        content = result.success
          ? `Added "${args[1]}" to YOLO denied commands`
          : `Failed: ${result.error}`;
      } else {
        content = `Usage: /yolo deny <command>`;
      }
      break;

    // Fix 4: Dry-run mode
    case "dry-run":
      autonomyManager.setDryRun(!autonomyManager.isDryRun());
      content = autonomyManager.isDryRun()
        ? `YOLO dry-run: ENABLED - showing what would execute without executing`
        : `YOLO dry-run: DISABLED - commands will execute normally`;
      break;

    // Fix 7: Execution log viewer
    case "log":
      content = autonomyManager.getExecutionLog(20);
      break;

    // Fix 10: Per-tool rules
    case "tool":
      if (args[1] && args[2]) {
        const toolName = args[1];
        const rule = args[2].toLowerCase();
        if (['auto', 'prompt', 'deny'].includes(rule)) {
          autonomyManager.setToolRule(toolName, rule as 'auto' | 'prompt' | 'deny');
          content = `Tool rule set: ${toolName} = ${rule}`;
        } else {
          content = `Invalid rule. Usage: /yolo tool <name> auto|prompt|deny`;
        }
      } else {
        const rules = autonomyManager.getToolRules();
        const entries = Object.entries(rules);
        if (entries.length === 0) {
          content = `No per-tool rules set.\nUsage: /yolo tool <name> auto|prompt|deny`;
        } else {
          content = `Per-tool YOLO rules:\n${entries.map(([k, v]) => `  ${k}: ${v}`).join('\n')}`;
        }
      }
      break;

    // Fix 12: Pause/Resume
    case "pause":
      autonomyManager.pauseYOLO();
      content = `YOLO mode PAUSED - manual approval required until /yolo resume`;
      break;

    case "resume":
      autonomyManager.resumeYOLO();
      content = `YOLO mode RESUMED - auto-approval active`;
      break;

    // Fix 5: Undo-all
    case "undo-all":
      content = autonomyManager.getYoloStartSnapshotId()
        ? `Restoring to YOLO start snapshot: ${autonomyManager.getYoloStartSnapshotId()}\nUse /restore ${autonomyManager.getYoloStartSnapshotId()} to complete.`
        : `No YOLO start snapshot available. YOLO may not have been enabled via /yolo on.`;
      break;

    case "summary":
      content = autonomyManager.getSessionSummary();
      break;

    case "status":
    default:
      content = autonomyManager.formatYOLOStatus();
      break;
  }

  return {
    handled: true,
...failureFlag(content),
    entry: {
      type: "assistant",
      content,
      timestamp: new Date(),
    },
  };
}

/**
 * Autonomy - Set autonomy level
 */
export function handleAutonomy(args: string[]): CommandHandlerResult {
  const autonomyManager = getAutonomyManager();
  const level = args[0]?.toLowerCase() as AutonomyLevel;

  if (level && ["suggest", "confirm", "auto", "full", "yolo"].includes(level)) {
    if ((level === 'full' || level === 'yolo') && isPermissionBypassDisabled()) return bypassRefusal();
    autonomyManager.setLevel(level);

    const descriptions: Record<AutonomyLevel, string> = {
      suggest: "Suggests changes, you approve each one",
      confirm: "Asks for confirmation on important operations",
      auto: "Auto-approves safe operations, confirms destructive ones",
      full: "Auto-approves all operations (use with caution)",
      yolo: "Full auto mode with no confirmations",
    };

    return {
      handled: true,
...failureFlag(`🎚️ Autonomy Level: ${level.toUpperCase()}

${descriptions[level]}`),
      entry: {
        type: "assistant",
        content: `🎚️ Autonomy Level: ${level.toUpperCase()}

${descriptions[level]}`,
        timestamp: new Date(),
      },
    };
  }

  const current = autonomyManager.getLevel();
  return {
    handled: true,
...failureFlag(`🎚️ Autonomy Settings

Current: ${current.toUpperCase()}

Levels:
  suggest  - Suggests changes, you approve each
  confirm  - Confirms important operations
  auto     - Auto-approves safe operations
  full     - Auto-approves everything
  yolo     - No confirmations at all

Usage: /autonomy <level>`),
    entry: {
      type: "assistant",
      content: `🎚️ Autonomy Settings

Current: ${current.toUpperCase()}

Levels:
  suggest  - Suggests changes, you approve each
  confirm  - Confirms important operations
  auto     - Auto-approves safe operations
  full     - Auto-approves everything
  yolo     - No confirmations at all

Usage: /autonomy <level>`,
      timestamp: new Date(),
    },
  };
}

/**
 * Pipeline - Run agent workflows
 */
export async function handlePipeline(args: string[]): Promise<CommandHandlerResult> {
  const pipelineName = args[0];
  const fs = await import('fs');
  const path = await import('path');
  const pipelineDir = path.join(process.cwd(), '.codebuddy', 'pipelines');

  if (!pipelineName || pipelineName === 'list') {
    let extraPipelines = '';
    if (fs.existsSync(pipelineDir)) {
      const files = fs.readdirSync(pipelineDir).filter(f => f.endsWith('.yaml') || f.endsWith('.json'));
      if (files.length > 0) {
        extraPipelines = '\n  📁 Custom Pipelines:\n' + files.map(f => `  • ${f.replace(/\.(yaml|json)$/, '')}`).join('\n');
      }
    }

    const content = `🔄 Available Pipelines

  • code-review: Comprehensive code review workflow
  • bug-fix: Systematic bug fixing workflow
  • feature-development: Feature development workflow
  • security-audit: Security audit workflow
  • documentation: Documentation generation workflow${extraPipelines}

Usage: /pipeline <name> [target]

Example: /pipeline feature-dev "Add a new endpoint to the API"`;

    return {
      handled: true,
...failureFlag(content),
      entry: {
        type: "assistant",
        content,
        timestamp: new Date(),
      },
    };
  }

  const target = args.slice(1).join(" ") || process.cwd();

  // Check for file-based pipeline
  const possiblePaths = [
    path.join(pipelineDir, `${pipelineName}.yaml`),
    path.join(pipelineDir, `${pipelineName}.yml`),
    path.join(pipelineDir, `${pipelineName}.json`),
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return {
        handled: true,
        passToAI: true,
        prompt: `Run the pipeline defined in "${p}" using target context: "${target}"

Steps should be executed one by one using the Pipeline system.`,
      };
    }
  }

  const pipelineSteps: Record<string, string> = {
    "code-review": `1. Analyze code structure
2. Check for code smells and anti-patterns
3. Review error handling
4. Check test coverage
5. Provide improvement suggestions`,
    "bug-fix": `1. Reproduce the issue
2. Analyze error messages and logs
3. Identify root cause
4. Implement fix
5. Verify fix and add tests`,
    "feature-development": `1. Understand requirements
2. Design implementation approach
3. Implement feature
4. Write tests
5. Document changes`,
    "security-audit": `1. Scan for common vulnerabilities
2. Check authentication/authorization
3. Review data handling
4. Check dependencies
5. Provide security recommendations`,
    "documentation": `1. Analyze code structure
2. Generate API documentation
3. Create usage examples
4. Update README if needed
5. Add inline comments`,
  };

  const steps = pipelineSteps[pipelineName] || "Execute the pipeline steps";

  return {
    handled: true,
    passToAI: true,
    prompt: `Run the ${pipelineName} pipeline on: ${target}

This involves:
${steps}

Execute each step and report results.`,
  };
}

/**
 * Parallel - Run parallel subagents
 */
export async function handleParallel(args: string[]): Promise<CommandHandlerResult> {
  const action = args[0]?.toLowerCase();
  
  if (action === 'explore') {
    const task = args.slice(1).join(' ');
    if (!task) return { handled: true,
    ...failureFlag('Usage: /parallel explore <task>'), entry: { type: 'assistant', content: 'Usage: /parallel explore <task>', timestamp: new Date() } };
    
    return {
      handled: true,
      passToAI: true,
      prompt: `Explore this topic using 3 specialized parallel agents (explorer, code-reviewer, and documenter):
      
Task: ${task}

Use the spawn_parallel_agents tool to launch them concurrently.`,
    };
  }

  if (action === 'research') {
    const topic = args.slice(1).join(' ');
    if (!topic) return { handled: true,
    ...failureFlag('Usage: /parallel research <topic>'), entry: { type: 'assistant', content: 'Usage: /parallel research <topic>', timestamp: new Date() } };
    
    // Lazy-load wide research
    const { runWideResearch } = await import('../../agent/wide-research.js');
    let endpoint: LlmEndpoint;
    try {
      const { requireAuxiliaryEndpoint } = await import('../../providers/auxiliary-llm.js');
      endpoint = requireAuxiliaryEndpoint('research', { purpose: 'the research', ownRoleOnly: true });
    } catch (error) {
      const content = `❌ ${error instanceof Error ? error.message : String(error)}`;
      return {
        handled: true,
...failureFlag(content),
        entry: { type: 'assistant', content, timestamp: new Date() },
      };
    }

    // A headless `/parallel research` has no agent to wire the workers.
    const { ensureResearchWorkerFactory } = await import('../research/wire-research-worker.js');
    await ensureResearchWorkerFactory();
    const result = await runWideResearch(topic, endpoint.apiKey, undefined, { baseURL: endpoint.baseURL, model: endpoint.model });
    return {
      handled: true,
      entry: {
        type: 'assistant',
        content: result.output || 'Research failed.',
        timestamp: new Date(),
      },
    };
  }

  const task = args.join(" ");

  if (!task || action === 'help') {
    return {
      handled: true,
...failureFlag(`🔀 Parallel Subagent Runner

Usage:
  /parallel <task description>   - Let AI decide how to parallelize
  /parallel explore <task>       - Use explorer, reviewer, and documenter agents
  /parallel research <topic>     - Multi-agent deep research (Manus AI-style)

Example: /parallel analyze all TypeScript files in src/`),
      entry: {
        type: "assistant",
        content: `🔀 Parallel Subagent Runner

Usage:
  /parallel <task description>   - Let AI decide how to parallelize
  /parallel explore <task>       - Use explorer, reviewer, and documenter agents
  /parallel research <topic>     - Multi-agent deep research (Manus AI-style)

Example: /parallel analyze all TypeScript files in src/`,
        timestamp: new Date(),
      },
    };
  }

  return {
    handled: true,
    passToAI: true,
    prompt: `Execute this task using parallel subagents where beneficial:

${task}

Consider splitting into parallel operations for:
- Independent file analysis
- Multiple search queries
- Concurrent API calls`,
  };
}

/**
 * Model Router - Configure dynamic model selection
 */
export function handleModelRouter(args: string[]): CommandHandlerResult {
  const action = args[0]?.toLowerCase();

  let content: string;

  switch (action) {
    case "auto":
      content = `🤖 Model Router: AUTO MODE

Models will be selected automatically based on task type.

Task Types:
  • search   → Fast model for quick searches
  • planning → Smart model for planning
  • coding   → Best model for code generation
  • review   → Smart model for reviews
  • debug    → Best model for debugging
  • docs     → Fast model for documentation
  • chat     → Default model for conversations`;
      break;

    case "manual":
      content = `🎛️ Model Router: MANUAL MODE

Use /model to change models manually.`;
      break;

    case "status":
    default: {
      const { routerTaskModels } = fallbackData;
      content = `🔄 Model Router Status

Mode: Manual (use /model-router auto to enable)

Task-to-Model Mapping:
  • search   → ${routerTaskModels.search}
  • planning → ${routerTaskModels.planning}
  • coding   → ${routerTaskModels.coding}
  • review   → ${routerTaskModels.review}
  • debug    → ${routerTaskModels.debug}
  • docs     → ${routerTaskModels.docs}
  • chat     → ${routerTaskModels.chat}

Commands:
  /model-router auto    - Enable auto selection
  /model-router manual  - Disable auto selection`;
      break;
    }
  }

  return {
    handled: true,
...failureFlag(content),
    entry: {
      type: "assistant",
      content,
      timestamp: new Date(),
    },
  };
}

/**
 * Skill - Manage specialized skills
 */
export function handleSkill(args: string[]): CommandHandlerResult {
  const skillManager = getSkillManager();
  const action = args[0]?.toLowerCase();

  let content: string;

  if (!action || action === "list") {
    const skills = skillManager.getAvailableSkills();
    const active = skillManager.getActiveSkill();

    content = `🎯 Available Skills

${skills
  .map((name) => {
    const skill = skillManager.getSkill(name);
    const isActive = active?.name === name;
    return `  ${isActive ? "✅" : "⚪"} ${name}\n     ${skill?.description || ""}`;
  })
  .join("\n\n")}

Commands:
  /skill list              - Show all skills
  /skill activate <name>   - Enable a skill
  /skill deactivate        - Disable current skill
  /skill <name>            - Quick activate`;
  } else if (action === "activate" && args[1]) {
    const skill = skillManager.activateSkill(args[1]);
    content = skill
      ? `✅ Activated skill: ${skill.name}\n\n${skill.description}`
      : `❌ Skill not found: ${args[1]}`;
  } else if (action === "deactivate") {
    skillManager.deactivateSkill();
    content = `⏸️ Skill deactivated`;
  } else {
    // Try to activate as skill name
    const skill = skillManager.activateSkill(action);
    if (skill) {
      content = `✅ Activated skill: ${skill.name}\n\n${skill.description}`;
    } else {
      content = `❌ Unknown skill: ${action}\n\nUse /skill list to see available skills`;
    }
  }

  return {
    handled: true,
...failureFlag(content),
    entry: {
      type: "assistant",
      content,
      timestamp: new Date(),
    },
  };
}

/**
 * Save Conversation - Export chat to file
 */
export function handleSaveConversation(
  args: string[],
  conversationHistory: ChatEntry[]
): CommandHandlerResult {
  const filename = args.join(" ") || undefined;
  const exporter = getConversationExporter();

  const result = exporter.export(conversationHistory, {
    format: 'markdown',
    includeToolResults: true,
    includeTimestamps: true,
    outputPath: filename,
  });

  if (result.success) {
    return {
      handled: true,
...failureFlag(`✅ Conversation saved!

📄 File: ${result.filePath}

The conversation has been exported in Markdown format.`),
      entry: {
        type: "assistant",
        content: `✅ Conversation saved!

📄 File: ${result.filePath}

The conversation has been exported in Markdown format.`,
        timestamp: new Date(),
      },
    };
  }

  return {
    handled: true,
...failureFlag(`❌ Failed to save conversation: ${result.error}`),
    entry: {
      type: "assistant",
      content: `❌ Failed to save conversation: ${result.error}`,
      timestamp: new Date(),
    },
  };
}

/**
 * Shortcuts - Display all keyboard shortcuts
 */
export function handleShortcuts(): CommandHandlerResult {
  const content = `
╔══════════════════════════════════════════════════════════════════╗
║                    ⌨️  KEYBOARD SHORTCUTS                         ║
╚══════════════════════════════════════════════════════════════════╝

── Navigation ─────────────────────────────────────────────────────

  Ctrl+R          Reverse search through command history
  Ctrl+P          Previous command in history
  Ctrl+N          Next command in history
  Up/Down         Navigate through history
  Tab             Auto-complete file paths and commands

── Editing ────────────────────────────────────────────────────────

  Ctrl+A          Move cursor to beginning of line
  Ctrl+E          Move cursor to end of line
  Ctrl+W          Delete word before cursor
  Ctrl+U          Clear entire line
  Ctrl+K          Delete from cursor to end of line
  Ctrl+L          Clear screen (keeps current input)
  Alt+Backspace   Delete previous word

── Control ────────────────────────────────────────────────────────

  Ctrl+C          Cancel current operation/interrupt
  Ctrl+D          Exit (when input is empty)
  Ctrl+Z          Suspend to background (Unix only)
  Enter           Submit input / Send message

── Multiline Input ────────────────────────────────────────────────

  Shift+Enter     New line without submitting
  Ctrl+Enter      Submit multiline input
  Esc             Cancel multiline mode

── Tool Confirmations ─────────────────────────────────────────────

  Y / Enter       Accept/confirm operation
  N               Reject operation
  A               Accept all remaining operations
  S               Skip this operation
  E               Edit before accepting

── Voice Mode (when enabled) ──────────────────────────────────────

  Ctrl+V          Toggle voice input on/off
  Space           Push-to-talk (hold while speaking)

── Special ────────────────────────────────────────────────────────

  /               Start slash command
  !               Run shell command directly (e.g., !ls -la)
  @               Reference a file (e.g., @src/index.ts)
  #               Add context tag (e.g., #urgent)

── Vim Mode (when enabled with /vim on) ───────────────────────────

  i               Enter insert mode
  Esc             Exit insert mode
  j/k             Navigate history (normal mode)
  dd              Delete line
  yy              Yank (copy) line
  p               Paste

───────────────────────────────────────────────────────────────────
  Tip: Use /shortcuts anytime to see this reference
───────────────────────────────────────────────────────────────────
`.trim();

  return {
    handled: true,
...failureFlag(content),
    entry: {
      type: "assistant",
      content,
      timestamp: new Date(),
    },
  };
}

/**
 * Tool Analytics - Show tool usage statistics
 */
export async function handleToolAnalytics(args: string[]): Promise<CommandHandlerResult> {
  // Lazy import to avoid circular dependencies
  const { getToolAnalytics } = await import('../../analytics/tool-analytics.js');
  const analytics = getToolAnalytics();
  await analytics.ready();
  const action = args[0]?.toLowerCase();

  let content: string;

  switch (action) {
    case 'clear':
      analytics.clear();
      content = 'Tool analytics data cleared.';
      break;

    case 'export':
      content = analytics.exportToJson();
      break;

    case 'save':
      await analytics.save();
      content = 'Tool analytics saved to disk.';
      break;

    case 'top':
      const limit = parseInt(args[1] ?? '') || 10;
      const topTools = analytics.getMostUsedTools(limit);
      const lines: string[] = ['Top Used Tools:', '-'.repeat(40)];
      for (const tool of topTools) {
        lines.push(`  ${tool.toolName}: ${tool.totalExecutions} uses (${tool.successRate.toFixed(1)}% success)`);
      }
      content = lines.join('\n');
      break;

    case 'suggest':
      const suggestions = analytics.suggestTools(args.slice(1).join(' '), args[1]);
      const suggLines: string[] = ['Suggested Tools:', '-'.repeat(40)];
      for (const s of suggestions.slice(0, 5)) {
        suggLines.push(`  ${s.toolName} (${(s.confidence * 100).toFixed(0)}% confidence)`);
        suggLines.push(`    ${s.reason}`);
      }
      content = suggLines.join('\n');
      break;

    default:
      content = analytics.formatAnalytics();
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
}
