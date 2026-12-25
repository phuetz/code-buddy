import { CodeBuddyAgent, ChatEntry } from "../agent/codebuddy-agent.js";
import { getSlashCommandManager } from "./slash-commands.js";
import { getEnhancedCommandHandler } from "./enhanced-command-handler.js";
import { GitWorkflowHandler } from "./workflow/git-workflow.js";
import { getErrorMessage } from "../types/index.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { updateCurrentModel } from "../utils/model-config.js";
import { sessionModelWarning, sessionProvider } from "../config/session-model.js";
import { setSwitchModelProvider, type SwitchModelProvider } from "./handlers/switch-handler.js";

export interface ClientCommandContext {
  agent: CodeBuddyAgent;
  chatHistory: ChatEntry[];
  setChatHistory: React.Dispatch<React.SetStateAction<ChatEntry[]>>;
  setIsProcessing: (processing: boolean) => void;
  setIsStreaming: (streaming: boolean) => void;
  setTokenCount: (count: number) => void;
  setProcessingTime: (time: number) => void;
  processingStartTime: React.MutableRefObject<number>;
  setInput: (input: string) => void;
  clearInput: () => void;
  resetHistory: () => void;
  setShowModelSelection: (show: boolean) => void;
  setSelectedModelIndex: (index: number) => void;
  availableModels: { model: string }[];
  processUserMessage: (input: string) => Promise<void>;
}

export class ClientCommandDispatcher {
  /**
   * Dispatches a command input to the appropriate handler.
   * @returns true if the input was handled as a command, false otherwise.
   */
  static async dispatch(
    input: string,
    context: ClientCommandContext
  ): Promise<boolean> {
    const trimmedInput = input.trim();

    try {
      // An active interview owns input before shell bypasses, slash commands and the agent loop.
      // Plain "oui" is a decision answer; automatic permissions cannot escape this boundary.
      const client = context.agent.getClient?.();
      if (client && getEnhancedCommandHandler().hasActiveGrill?.(client)
        && !/^\/grill(?:\s|$)/.test(trimmedInput)) {
        if (/^\/(?:help|aide)$/.test(trimmedInput)) {
          return await this.delegateToEnhanced('__GRILL__', input, context, ['help']);
        }
        if (/^\/(?:exit|quit)$/.test(trimmedInput)) {
          await this.delegateToEnhanced('__GRILL__', input, context, ['cancel']);
          process.exit(0);
          return true;
        }
        return await this.delegateToEnhanced('__GRILL__', input, context, ['answer', trimmedInput]);
      }
      // 1. Handle Slash Commands
      if (trimmedInput.startsWith("/")) {
        return await this.handleSlashCommand(trimmedInput, context);
      }

      // 2. Handle Shell Bypass
      if (trimmedInput.startsWith("!")) {
        await this.handleShellBypass(trimmedInput.slice(1).trim(), context);
        return true;
      }

      // 3. Handle Direct Bash Commands (Legacy/Quick Access)
      if (this.isDirectBashCommand(trimmedInput)) {
        await this.handleDirectBashCommand(trimmedInput, context);
        return true;
      }
    } catch (error) {
      this.finishCommandWithMessage(
        context,
        `Command failed: ${getErrorMessage(error)}`,
      );
      return true;
    }

    return false;
  }

  private static finishCommandWithMessage(
    context: ClientCommandContext,
    content: string,
  ): void {
    const entry: ChatEntry = {
      type: "assistant",
      content,
      timestamp: new Date(),
    };
    context.setChatHistory((prev) => [...prev, entry]);
    context.setIsProcessing(false);
    context.setIsStreaming(false);
    context.setTokenCount(0);
    context.setProcessingTime(0);
    context.processingStartTime.current = 0;
    context.clearInput();
  }

  private static async handleResume(
    originalInput: string,
    context: ClientCommandContext,
  ): Promise<void> {
    const {
      listResumableSessions,
      formatResumeList,
      resumeIntoChat,
    } = await import("./handlers/resume-handler.js");
    const id = originalInput.trim().split(/\s+/).slice(1).join(" ").trim();
    context.clearInput();
    if (id) {
      const outcome = await resumeIntoChat(context.agent, id, context.setChatHistory);
      // Comme /clear : le compteur de la conversation précédente ne vaut plus.
      if (outcome.kind === "resumed") context.setTokenCount(0);
      return;
    }
    const store = context.agent.getSessionStore();
    const rows = listResumableSessions(store.listSessions(), {
      cwd: process.cwd(),
      excludeId: store.getCurrentSessionId(),
    });
    if (rows.length > 0) {
      const { requestSessionPicker } = await import("./session-picker-request.js");
      if (requestSessionPicker(rows)) return;
    }
    this.finishCommandWithMessage(context, formatResumeList(rows));
  }

  private static async handleSlashCommand(
    input: string,
    context: ClientCommandContext
  ): Promise<boolean> {
    // Keep the historical plural spelling on the same live-agent path.
    input = input.replace(/^\/models(?=\s|$)/, '/model');
    const slashManager = getSlashCommandManager();
    const result = slashManager.execute(input);

    if (result.success && result.prompt) {
      // Handle Internal Special Commands
      if (await this.handleInternalCommand(result.prompt, input, context)) {
        return true;
      }

      // Handle Enhanced Commands (__COMMAND__)
      if (result.prompt.startsWith("__") && result.prompt.endsWith("__")) {
        return await this.handleEnhancedCommand(result.prompt, input, context);
      }
      
      // If it's a slash command that returns a prompt (but not special), send to AI
      await context.processUserMessage(result.prompt);
      context.clearInput();
      return true;

    } else if (!result.success) {
      // Legacy fallback for commands not in SlashCommandManager yet or explicit errors
      if (input === "/commit-and-push") {
        await GitWorkflowHandler.handleCommitAndPush(context);
        return true;
      }

      if (input === "/models") {
         context.setShowModelSelection(true);
         context.setSelectedModelIndex(0);
         context.clearInput();
         return true;
      }
      
      if (input.startsWith("/models ")) {
         await this.handleModelSwitch(input, context);
         return true;
      }

      if (input === "/exit" || input === "/quit") {
          process.exit(0);
      }

      this.finishCommandWithMessage(context, result.error || "Unknown command");
      return true;
    }

    return false;
  }

  /**
   * Handles internal command tokens by delegating to EnhancedCommandHandler.
   * Applies UI-specific side effects for commands that need them
   * (e.g., clearing chat state, opening model picker).
   */
  private static async handleInternalCommand(
    token: string,
    originalInput: string,
    context: ClientCommandContext
  ): Promise<boolean> {
    // Intercept /context stats — route to __CONTEXT_STATS__ with agent proxy
    if (token === "__CONTEXT__") {
      const contextArgs = originalInput.trim().split(/\s+/).slice(1);
      if (contextArgs[0]?.toLowerCase() === 'stats') {
        return await this.delegateToEnhanced("__CONTEXT_STATS__", originalInput, context, contextArgs.slice(1));
      }
      // Fall through to enhanced handler for other /context subcommands
      return false;
    }

    // /resume : sans argument, sélecteur de l'interface ; avec un id, reprise directe.
    if (token === "__RESUME_SESSION__") {
      await this.handleResume(originalInput, context);
      return true;
    }

    // __CHANGE_MODEL__ without args opens the interactive model picker UI
    if (token === "__CHANGE_MODEL__") {
      const args = originalInput.trim().split(/\s+/).slice(1);
      if (args.length === 0) {
        context.setShowModelSelection(true);
        context.setSelectedModelIndex(Math.max(0, context.availableModels.findIndex(option => option.model === context.agent.getCurrentModel())));
        context.clearInput();
        return true;
      }
      if (args[0] === 'auto' || args[0] === 'list') {
        return await this.delegateToEnhanced(token, originalInput, context);
      }
      await this.handleModelSwitch(originalInput, context);
      return true;
    }

    // `/new <model>` changes the running agent, like `/model`.
    if (token === "__NEW__") {
      const [model] = originalInput.trim().split(/\s+/).slice(1);
      if (model) await this.switchModel(model, context);
      return await this.delegateToEnhanced(token, originalInput, context, []);
    }

    // __CLEAR_CHAT__ needs UI state resets beyond what the handler provides
    if (token === "__CLEAR_CHAT__") {
      const handled = await this.delegateToEnhanced(token, originalInput, context);
      if (handled) {
        // Apply UI-specific side effects
        context.agent.clearChat();
        context.setChatHistory([]);
        context.setIsProcessing(false);
        context.setIsStreaming(false);
        context.setTokenCount(0);
        context.setProcessingTime(0);
        context.processingStartTime.current = 0;
        ConfirmationService.getInstance().resetSession();
        context.resetHistory();
      }
      return handled;
    }

    // All other internal tokens: delegate directly to EnhancedCommandHandler
    if (token.startsWith("__") && token.endsWith("__")) {
      return await this.delegateToEnhanced(token, originalInput, context);
    }

    return false;
  }

  /**
   * Delegates a command token to EnhancedCommandHandler, applying standard
   * result handling (add entry to chat, pass prompt to AI, clear input).
   */
  private static async delegateToEnhanced(
    token: string,
    originalInput: string,
    context: ClientCommandContext,
    overrideArgs?: string[]
  ): Promise<boolean> {
    const enhancedHandler = getEnhancedCommandHandler();
    enhancedHandler.setConversationHistory(context.chatHistory);
    enhancedHandler.setCodeBuddyClient(context.agent.getClient());
    enhancedHandler.setAgentProxy({
      getContextStats: () => context.agent.getContextStats(),
      formatContextStats: () => context.agent.formatContextStats(),
      getCurrentModel: () => context.agent.getCurrentModel(),
      getMemoryScope: () => context.agent.getMemoryScope(),
      getCurrentSessionId: () => context.agent.getCurrentSessionId?.() ?? null,
      getContextMemoryMetrics: () => context.agent.getContextMemoryMetrics(),
      getCompressionStats: () => context.agent.getCompressionStats(),
      getContextBudgetBreakdown: () => context.agent.getContextBudgetBreakdown(),
    });

    setSwitchModelProvider(this.createSwitchModelProvider(context));

    const args = overrideArgs ?? originalInput.trim().split(" ").slice(1);
    const handlerResult = await enhancedHandler.handleCommand(token, args, originalInput);

    if (handlerResult.handled) {
      if (handlerResult.compactionRequested) {
        context.agent.requestManualCompaction();
      }
      if (handlerResult.entry) {
        context.setChatHistory((prev) => [...prev, handlerResult.entry!]);
      }

      if (handlerResult.passToAI && handlerResult.prompt) {
        await context.processUserMessage(handlerResult.prompt);
      }

      context.clearInput();
      return true;
    }

    const commandName = originalInput.trim().split(/\s+/)[0] || token;
    this.finishCommandWithMessage(
      context,
      `Command ${commandName} is registered but has no conversation-loop handler yet. Use /help to see working commands.`,
    );
    return true;
  }

  /** Session-only /switch overrides, keyed by the live agent. */
  private static readonly switchState = new WeakMap<object, { baseModel: string; switched: string | null }>();

  /**
   * Back /switch with the running agent so it changes the model used by the
   * next turns (session only, unlike /model which also saves the preference).
   */
  private static createSwitchModelProvider(context: ClientCommandContext): SwitchModelProvider {
    const agent = context.agent;
    const state = () => {
      let current = this.switchState.get(agent);
      if (!current) {
        current = { baseModel: agent.getCurrentModel(), switched: null };
        this.switchState.set(agent, current);
      }
      return current;
    };
    return {
      getAvailableModels: () => context.availableModels.map(option => option.model),
      getCurrentModel: () => agent.getCurrentModel(),
      getSwitchedModel: () => this.switchState.get(agent)?.switched ?? null,
      getModelWarning: (model) => sessionModelWarning(model, agent.getClient()),
      setSwitchedModel: (model) => {
        const current = state();
        if (model === null) {
          if (current.switched !== null) agent.setModel(current.baseModel);
          this.switchState.delete(agent);
          return;
        }
        agent.setModel(model);
        current.switched = model;
      },
    };
  }

  private static async handleEnhancedCommand(
    token: string,
    originalInput: string,
    context: ClientCommandContext
  ): Promise<boolean> {
      return await this.delegateToEnhanced(token, originalInput, context);
  }

  private static async handleModelSwitch(input: string, context: ClientCommandContext) {
    const args = input.trim().split(/\s+/).slice(1);
    const model = args[0];
    if (!model || args.length !== 1) {
      this.finishCommandWithMessage(context, 'Usage: /model <model-name>');
      return;
    }
    await this.switchModel(model, context);
    context.clearInput();
  }

  /**
   * The running session first, then the preference: a failed save leaves the choice
   * active here. A name of another family or an unknown one is accepted with a warning.
   */
  private static async switchModel(model: string, context: ClientCommandContext): Promise<void> {
    const client = context.agent.getClient();
    // Change the running client and its context/token limits before announcing success.
    await context.agent.setModel(model);
    // An explicit choice becomes the new base for later /switch auto.
    this.switchState.delete(context.agent);
    let unsaved = '';
    try {
      updateCurrentModel(model, sessionProvider(client));
    } catch (error) {
      unsaved = `. Could not save the preference: ${getErrorMessage(error)}`;
    }
    const warning = sessionModelWarning(model, client);
    const content = `Switched to model: ${model}${unsaved}${warning ? `\nWarning: ${warning}` : ''}`;
    context.setChatHistory(prev => [...prev, { type: 'assistant', content, timestamp: new Date() }]);
  }

  private static async handleShellBypass(command: string, context: ClientCommandContext) {
    if (!command) {
      const errorEntry: ChatEntry = {
        type: "assistant",
        content: "Usage: !<command> - Execute shell command directly\nExample: !ls -la",
        timestamp: new Date(),
      };
      context.setChatHistory((prev) => [...prev, errorEntry]);
      context.clearInput();
      return;
    }

    const userEntry: ChatEntry = {
      type: "user",
      content: `!${command}`,
      timestamp: new Date(),
    };
    context.setChatHistory((prev) => [...prev, userEntry]);

    try {
      const result = await context.agent.executeBashCommand(command);

      const commandEntry: ChatEntry = {
        type: "tool_result",
        content: result.success
          ? result.output || "Command completed"
          : result.error || "Command failed",
        timestamp: new Date(),
        toolCall: {
          id: `shell_bypass_${Date.now()}`,
          type: "function",
          function: {
            name: "bash",
            arguments: JSON.stringify({ command }),
          },
        },
        toolResult: result,
      };
      context.setChatHistory((prev) => [...prev, commandEntry]);
    } catch (error) {
      const errorEntry: ChatEntry = {
        type: "assistant",
        content: `Error executing command: ${getErrorMessage(error)}`,
        timestamp: new Date(),
      };
      context.setChatHistory((prev) => [...prev, errorEntry]);
    }

    context.clearInput();
  }

  private static isDirectBashCommand(input: string): boolean {
    const directBashCommands = [
      "ls", "pwd", "cd", "cat", "mkdir", "touch", 
      "echo", "grep", "find", "cp", "mv", "rm"
    ];
    const firstWord = input.trim().split(" ")[0];
    return directBashCommands.includes(firstWord ?? "");
  }

  private static async handleDirectBashCommand(command: string, context: ClientCommandContext) {
      const userEntry: ChatEntry = {
        type: "user",
        content: command,
        timestamp: new Date(),
      };
      context.setChatHistory((prev) => [...prev, userEntry]);

      try {
        const result = await context.agent.executeBashCommand(command);

        const commandEntry: ChatEntry = {
          type: "tool_result",
          content: result.success
            ? result.output || "Command completed"
            : result.error || "Command failed",
          timestamp: new Date(),
          toolCall: {
            id: `bash_${Date.now()}`,
            type: "function",
            function: {
              name: "bash",
              arguments: JSON.stringify({ command }),
            },
          },
          toolResult: result,
        };
        context.setChatHistory((prev) => [...prev, commandEntry]);
      } catch (error) {
        const errorEntry: ChatEntry = {
          type: "assistant",
          content: `Error executing command: ${getErrorMessage(error)}`,
          timestamp: new Date(),
        };
        context.setChatHistory((prev) => [...prev, errorEntry]);
      }

      context.clearInput();
  }
}
