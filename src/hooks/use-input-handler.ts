import { useTerminalInput } from './use-terminal-input.js';
import { inkControlsEnabled } from '../ui/ink-audit.js';
import { formatLocalPromptActivity } from '../cli/headless-prompt-progress.js';
import { useState, useMemo, useEffect, useRef } from "react";
import { useApp, useStdin } from "ink";
import { promises as fsPromises } from "fs";
import path from "path";
import * as yaml from 'js-yaml';
import type { CodeBuddyAgent, ChatEntry } from "../agent/codebuddy-agent.js";
import { ConfirmationService } from "../utils/confirmation-service.js";
import { getPermissionModeManager } from "../security/permission-modes.js";
import { useEnhancedInput, Key } from "./use-enhanced-input.js";
import { getErrorMessage } from "../types/index.js";

import { filterCommandSuggestions } from "../ui/components/CommandSuggestions.js";
import { knownModelChoices, menuModels, refreshModelChoices } from "../config/model-choices.js";
import { loadModelConfig } from "../utils/model-config.js";

// Import enhanced features
import { getSlashCommandManager } from "../commands/slash-commands.js";
import { getTTSManager } from "../input/text-to-speech.js";
import { ClientCommandDispatcher, ClientCommandContext } from "../commands/client-dispatcher.js";
import { getEnhancedCommandHandler } from '../commands/enhanced-command-handler.js';

// Import file autocomplete
import { extractFileReference, getFileSuggestions, FileSuggestion } from "../ui/components/FileAutocomplete.js";

// Import interaction logger for session tracking
import { getInteractionLogger } from "../logging/interaction-logger.js";
import { maybeContinueGoalAfterTurn } from "../goals/goal-loop.js";
import { logger } from '../utils/logger.js';
import { isFeatureEnabled } from '../config/feature-flags.js';
import { sendBellNotification } from '../utils/terminal-notifications.js';
import { takeFirstUseHint } from "../utils/first-use-hints.js";
import type { StreamingChunk } from '../agent/types.js';

// Import history manager for persistent command history
import { getHistoryManager } from "../utils/history-manager.js";

interface UseInputHandlerProps {
  agent: CodeBuddyAgent;
  chatHistory: ChatEntry[];
  setChatHistory: React.Dispatch<React.SetStateAction<ChatEntry[]>>;
  setIsProcessing: (processing: boolean) => void;
  setIsStreaming: (streaming: boolean) => void;
  setTokenCount: (count: number) => void;
  setProcessingTime: (time: number) => void;
  setCurrentActivity?: (activity: string) => void;
  processingStartTime: React.MutableRefObject<number>;
  isProcessing: boolean;
  isStreaming: boolean;
  isConfirmationActive?: boolean;
  appendStreamingContent?: (content: string) => void;
  finalizeStreamingEntry?: (updates?: Partial<ChatEntry>) => void;
  updateToolCallEntry?: (toolCallId: string, updates: Partial<ChatEntry>) => void;
  onAskUser?: (question: NonNullable<StreamingChunk['askUser']>) => Promise<void>;
}

interface CommandSuggestion {
  command: string;
  description: string;
}

interface ModelOption {
  model: string;
}

export function useInputHandler({
  agent,
  chatHistory,
  setChatHistory,
  setIsProcessing,
  setIsStreaming,
  setTokenCount,
  setProcessingTime,
  setCurrentActivity,
  processingStartTime,
  isProcessing,
  isStreaming,
  isConfirmationActive = false,
  appendStreamingContent,
  finalizeStreamingEntry,
  updateToolCallEntry,
  onAskUser,
}: UseInputHandlerProps) {
  const [showCommandSuggestions, setShowCommandSuggestions] = useState(false);
  const [selectedCommandIndex, setSelectedCommandIndex] = useState(0);
  const commandSelectionMoved = useRef(false);
  const [showModelSelection, setShowModelSelection] = useState(false);
  const [selectedModelIndex, setSelectedModelIndex] = useState(0);
  const [showFileAutocomplete, setShowFileAutocomplete] = useState(false);
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const [fileSuggestions, setFileSuggestions] = useState<FileSuggestion[]>([]);
  const [autoEditEnabled, setAutoEditEnabled] = useState(() => {
    const confirmationService = ConfirmationService.getInstance();
    const sessionFlags = confirmationService.getSessionFlags();
    // `--permission-mode acceptEdits` (or a wider mode) already applies
    // edits without asking: the footer must not say « ask first ».
    const mode = getPermissionModeManager().getMode();
    return sessionFlags.allOperations || mode === 'acceptEdits' || mode === 'dontAsk' || mode === 'bypassPermissions';
  });

  const [busyMode, setBusyMode] = useState<'queue' | 'steer' | 'interrupt'>('queue');
  const busyModeRef = useRef(busyMode);
  const [inputNotice, setInputNotice] = useState('');
  const clipboardPending = useRef(false);
  const runningTurn = useRef(false);
  const pendingMessages = useRef<string[]>([]);
  const [queuedMessageCount, setQueuedMessageCount] = useState(0);

  useEffect(() => {
    if (isProcessing || isStreaming || runningTurn.current) return;
    const next = pendingMessages.current.shift();
    if (next !== undefined) {
      setQueuedMessageCount(pendingMessages.current.length);
      // No turn is streaming here, so a tip entry cannot split a streaming message.
      const tip = takeFirstUseHint('message_queued');
      if (tip) setChatHistory((prev) => [...prev, { type: "assistant", content: `💡 ${tip}`, timestamp: new Date() }]);
      void processUserMessage(next);
    }
  }, [isProcessing, isStreaming, queuedMessageCount]);

  // Track last escape time for double-escape detection
  const lastEscapeTimeRef = useRef<number>(0);
  const DOUBLE_ESCAPE_THRESHOLD = 500; // ms

  // Goal loop (Ralph loop): monotonically increasing turn sequence. A real
  // user submit mid-turn bumps it, which voids the stale turn's continuation
  // (the judge then runs after the user's turn instead — Hermes preemption).
  const turnSeqRef = useRef(0);
  const goalInterruptedRef = useRef(false);

  /**
   * Save instruction to .codebuddyrules file (Standard # capture)
   */
  const saveInstructionToCodeBuddyRules = async (instruction: string): Promise<string> => {
    const codebuddyrulesPath = path.join(process.cwd(), '.codebuddyrules');

    try {
      let rules: { instructions?: string[] } = {};

      // Load existing rules if file exists
      const exists = await fsPromises.access(codebuddyrulesPath).then(() => true).catch(() => false);
      if (exists) {
        const content = await fsPromises.readFile(codebuddyrulesPath, 'utf-8');
        try {
          rules = yaml.load(content) as { instructions?: string[] } || {};
        } catch {
          // If parsing fails, treat existing content as raw
          rules = { instructions: [] };
        }
      }

      // Ensure instructions array exists
      if (!rules.instructions) {
        rules.instructions = [];
      }

      // Add the new instruction if not already present
      if (!rules.instructions.includes(instruction)) {
        rules.instructions.push(instruction);
      }

      // Write back to file
      await fsPromises.writeFile(codebuddyrulesPath, yaml.dump(rules, { lineWidth: -1 }));

      return `Instruction saved to .codebuddyrules:\n  "${instruction}"`;
    } catch (error) {
      return `Failed to save instruction: ${getErrorMessage(error)}`;
    }
  };

  // Helper functions for handleSpecialKey
  const handleEscapeKey = (_key: Key): boolean => {
    if (showCommandSuggestions) {
      setShowCommandSuggestions(false);
      setSelectedCommandIndex(0);
      return true;
    }
    if (showModelSelection) {
      setShowModelSelection(false);
      setSelectedModelIndex(0);
      return true;
    }
    if (showFileAutocomplete) {
      setShowFileAutocomplete(false);
      setSelectedFileIndex(0);
      return true;
    }
    if (isProcessing || isStreaming) {
      goalInterruptedRef.current = true;
      agent.abortCurrentOperation();
      setIsProcessing(false);
      setIsStreaming(false);
      setTokenCount(0);
      setProcessingTime(0);
      processingStartTime.current = 0;
      return true;
    }

    // Double-escape detection for checkpoint rewind (natively Esc+Esc)
    const now = Date.now();
    const timeSinceLastEscape = now - lastEscapeTimeRef.current;
    lastEscapeTimeRef.current = now;

    if (timeSinceLastEscape < DOUBLE_ESCAPE_THRESHOLD) {
      // Double escape - trigger checkpoint rewind via /undo command
      handleDirectCommand('/undo');
      return true;
    }

    return false; // Let default escape handling work
  };

  const handleCommandSuggestionsNav = (key: Key): boolean => {
    const commandName = input.trim().split(/\s+/)[0]?.slice(1);
    // Enter runs an explicitly typed command; Tab is completion only.
    if (key.return && !commandSelectionMoved.current && commandName &&
        (getSlashCommandManager().getCommand(commandName) || commandName === 'models')) {
      setShowCommandSuggestions(false);
      setSelectedCommandIndex(0);
      void handleInputSubmit(input);
      return true;
    }
    const filteredSuggestions = filterCommandSuggestions(
      commandSuggestions,
      input
    );

    if (filteredSuggestions.length === 0) {
      setShowCommandSuggestions(false);
      setSelectedCommandIndex(0);
      return false; // Continue processing
    } else {
      if (key.upArrow) {
        commandSelectionMoved.current = true;
        setSelectedCommandIndex((prev) =>
          prev === 0 ? filteredSuggestions.length - 1 : prev - 1
        );
        return true;
      }
      if (key.downArrow) {
        commandSelectionMoved.current = true;
        setSelectedCommandIndex(
          (prev) => (prev + 1) % filteredSuggestions.length
        );
        return true;
      }
      if (key.tab || key.return || (key.rightArrow && !key.ctrl && !key.meta && !key.shift && cursorPosition === input.length)) {
        const safeIndex = Math.min(
          selectedCommandIndex,
          filteredSuggestions.length - 1
        );
        const selectedSuggestion = filteredSuggestions[safeIndex] as { command: string; isArgument?: boolean };

        let newInput: string;
        if (selectedSuggestion.isArgument) {
          // For arguments, keep the command and add the argument
          const parts = input.trim().split(/\s+/);
          const baseCommand = parts[0]; // e.g., "/ai-test"
          newInput = `${baseCommand} ${selectedSuggestion.command}`;

          // If Enter was pressed, execute the full command directly
          if (key.return) {
            setShowCommandSuggestions(false);
            setSelectedCommandIndex(0);
            clearInput();
            // Execute the full command directly
            handleDirectCommand(newInput);
            return true;
          }
        } else {
          // For commands, just use the command
          newInput = selectedSuggestion.command;
          if (key.return) {
            setShowCommandSuggestions(false);
            setSelectedCommandIndex(0);
            void handleInputSubmit(newInput);
            return true;
          }
          newInput += ' ';
        }

        setInput(newInput);
        setCursorPosition(newInput.length);
        setShowCommandSuggestions(false);
        setSelectedCommandIndex(0);
        return true;
      }
    }
    return false;
  };

  const handleModelSelectionNav = (key: Key): boolean => {
    if (key.leftArrow || key.escape) {
      setShowModelSelection(false);
      setSelectedModelIndex(0);
      return true;
    }
    if (availableModels.length === 0) return true;
    if (key.upArrow) {
      setSelectedModelIndex((prev) =>
        prev === 0 ? availableModels.length - 1 : prev - 1
      );
      return true;
    }
    if (key.downArrow) {
      setSelectedModelIndex((prev) => (prev + 1) % availableModels.length);
      return true;
    }
    if (key.tab || key.return || key.rightArrow) {
      const selectedModel = availableModels[selectedModelIndex];
      if (selectedModel) {
        handleDirectCommand(`/models ${selectedModel.model}`);
      }

      setShowModelSelection(false);
      setSelectedModelIndex(0);
      return true;
    }
    return true; // Keep typing from modifying the draft while choosing a model.
  };

  const handleFileAutocompleteNav = (key: Key): boolean => {
    if (fileSuggestions.length > 0) {
      if (key.upArrow) {
        setSelectedFileIndex((prev) =>
          prev === 0 ? fileSuggestions.length - 1 : prev - 1
        );
        return true;
      }
      if (key.downArrow) {
        setSelectedFileIndex((prev) => (prev + 1) % fileSuggestions.length);
        return true;
      }
      if (key.tab || key.return || (key.rightArrow && !key.ctrl && !key.meta && !key.shift && cursorPosition === input.length)) {
        const selectedFile = fileSuggestions[selectedFileIndex];
        const { startPos } = extractFileReference(input);

        if (selectedFile && startPos >= 0) {
          // Replace the @ reference with the selected file path
          const beforeAt = input.slice(0, startPos);
          const filePath = selectedFile.isDirectory
            ? `@${selectedFile.path}/`
            : `@${selectedFile.path}`;
          const newInput = beforeAt + filePath + (selectedFile.isDirectory ? '' : ' ');

          setInput(newInput);
          setCursorPosition(newInput.length);
          setShowFileAutocomplete(false);
          setSelectedFileIndex(0);

          // If it's a directory and Enter was pressed, refresh suggestions
          if (selectedFile.isDirectory && key.return) {
            // Keep autocomplete open for directory navigation
            setTimeout(() => {
              const newSuggestions = getFileSuggestions(selectedFile.path + '/');
              setFileSuggestions(newSuggestions.slice(0, 8));
              if (newSuggestions.length > 0) {
                setShowFileAutocomplete(true);
              }
            }, 0);
          }
        }
        return true;
      }
      if (key.escape) {
        setShowFileAutocomplete(false);
        setSelectedFileIndex(0);
        return true;
      }
    }
    return false;
  };

  const handleSpecialKey = (key: Key): boolean => {
    // Don't handle input if confirmation dialog is active
    if (isConfirmationActive) {
      return true; // Prevent default handling
    }

    // Handle shift+tab to toggle auto-edit mode
    if (key.shift && key.tab) {
      const newAutoEditState = !autoEditEnabled;
      setAutoEditEnabled(newAutoEditState);

      const confirmationService = ConfirmationService.getInstance();
      if (newAutoEditState) {
        // Enable auto-edit: set all operations to be accepted
        confirmationService.setSessionFlag("allOperations", true);
      } else {
        // Disable auto-edit: reset session flags
        confirmationService.resetSession();
      }
      return true; // Handled
    }

    // Handle escape key
    if (key.escape) {
      return handleEscapeKey(key);
    }

    // Handle command suggestions navigation
    if (showCommandSuggestions) {
      const handled = handleCommandSuggestionsNav(key);
      if (handled) return true;
      return handled;
    }

    // Handle model selection navigation
    if (showModelSelection) {
      const handled = handleModelSelectionNav(key);
      if (handled) return true;
    }

    // Handle file autocomplete navigation
    if (showFileAutocomplete) {
      const handled = handleFileAutocompleteNav(key);
      if (handled) return true;
    }

    return false; // Let default handling proceed
  };

  const pasteClipboardImage = async () => {
    if (clipboardPending.current) return;
    clipboardPending.current = true;
    try {
      const { getModelToolConfig } = await import('../config/model-tools.js');
      if (!getModelToolConfig(agent.getCurrentModel()).supportsVision) {
        setInputNotice('Ce modèle ne prend pas en charge les images. /model pour changer.');
        return;
      }
      const { getMultimodalInputManager } = await import('../input/multimodal-input.js');
      // A path without spaces keeps @image: usable by the mention parser.
      const image = await getMultimodalInputManager().loadFromClipboard();
      insertAtCursor(` @image:${encodeURIComponent(image.localPath)} `);
      setInputNotice('Image jointe au brouillon. Entrée pour envoyer.');
    } catch (error) {
      setInputNotice(`Collage impossible : ${getErrorMessage(error)}`);
    } finally {
      clipboardPending.current = false;
    }
  };

  const handleInputSubmit = async (userInput: string) => {
    const busyCommand = /^\/busy(?:\s+(\S+))?\s*$/.exec(userInput);
    if (busyCommand) {
      const mode = busyCommand[1];
      if (mode === 'queue' || mode === 'steer' || mode === 'interrupt') {
        const waiting = agent.getMessageQueue().drain();
        pendingMessages.current.push(...waiting.map(message => message.content));
        setQueuedMessageCount(pendingMessages.current.length);
        busyModeRef.current = mode;
        setBusyMode(mode);
        agent.setMessageQueueMode(mode === 'steer' ? 'steer' : 'followup');
        setInputNotice(`Mode occupé : ${mode}`);
      } else {
        setInputNotice(`Mode occupé : ${busyModeRef.current}. /busy queue|steer|interrupt`);
      }
      clearInput();
      return;
    }
    if (userInput.trim() === '/paste-image') {
      clearInput();
      await pasteClipboardImage();
      return;
    }

    if (userInput === 'exit' || userInput === 'quit') {
      // When explicitly enabled, finish session learning before exiting.
      if (isFeatureEnabled('USER_MODEL_DIALECTIC_ON_SESSION_END')) {
        await import('../memory/user-model.js')
          .then(({ runUserDialecticInference }) =>
            runUserDialecticInference(chatHistory, process.cwd(), agent.getClient()))
          .catch((err: unknown) => {
            logger.debug('Failed to run user model dialectic inference', { error: String(err) });
          });
      }
      process.exit(0);
      return;
    }

    if (userInput.trim()) {
      const grillClient = agent.getClient?.();
      if (grillClient && getEnhancedCommandHandler().hasActiveGrill?.(grillClient)) {
        await handleDirectCommand(userInput);
        return;
      }
      // Add to persistent history (for Ctrl+R and /history command)
      const historyManager = getHistoryManager();
      historyManager.add(userInput);

      // Handle # instruction capture - save to .codebuddyrules (Standard)
      if (userInput.startsWith("#")) {
        const instruction = userInput.slice(1).trim();
        if (instruction) {
          const result = await saveInstructionToCodeBuddyRules(instruction);
          const entry: ChatEntry = {
            type: "assistant",
            content: result,
            timestamp: new Date(),
          };
          setChatHistory((prev) => [...prev, entry]);
        } else {
          const helpEntry: ChatEntry = {
            type: "assistant",
            content: `# Instruction Capture\n\nUsage: #<instruction>\n\nSave a project-specific instruction to .codebuddyrules.\n\nExamples:\n  # Always use TypeScript strict mode\n  # Prefer functional components over class components\n  # Use conventional commits format`,
            timestamp: new Date(),
          };
          setChatHistory((prev) => [...prev, helpEntry]);
        }
        clearInput();
        return;
      }

      // Handle ! shell bypass prefix - execute command directly without AI
      if (userInput.startsWith("!")) {
        // Delegate to dispatcher for consistency?
        // Or keep direct call? Dispatcher handles it too.
        await handleDirectCommand(userInput);
        return;
      }

      // For slash commands, handleDirectCommand handles clearInput
      // For regular messages, we need to handle it here
      if (userInput.startsWith("/")) {
        await handleDirectCommand(userInput);
      } else {
        // A turn started outside processUserMessage (the CLI initial message in
        // ChatInterface) only raises isProcessing/isStreaming, not runningTurn.
        const turnBusy = runningTurn.current || isProcessing || isStreaming;
        if (turnBusy || pendingMessages.current.length > 0) {
          if (turnBusy && busyModeRef.current === 'steer') {
            agent.getMessageQueue().enqueue({ content: userInput, source: 'cli', timestamp: new Date() });
            setInputNotice('Orientation transmise au tour en cours.');
          } else {
            pendingMessages.current.push(userInput);
            setQueuedMessageCount(pendingMessages.current.length);
            if (turnBusy && busyModeRef.current === 'interrupt') {
              goalInterruptedRef.current = true;
              agent.abortCurrentOperation();
            }
          }
        } else {
          await processUserMessage(userInput);
        }
      }
    }
  };

  // Removed handleShellBypass as it's now in ClientCommandDispatcher

  const handleInputChange = (newInput: string) => {
    commandSelectionMoved.current = false;
    // Update command suggestions based on input
    if (newInput.startsWith("/")) {
      setShowCommandSuggestions(true);
      setSelectedCommandIndex(0);
      setShowFileAutocomplete(false);
    } else {
      setShowCommandSuggestions(false);
      setSelectedCommandIndex(0);

      // Check for @ file references
      const { found, partial } = extractFileReference(newInput);
      if (found) {
        const suggestions = getFileSuggestions(partial);
        setFileSuggestions(suggestions.slice(0, 8));
        setShowFileAutocomplete(suggestions.length > 0);
        setSelectedFileIndex(0);
      } else {
        setShowFileAutocomplete(false);
        setFileSuggestions([]);
      }
    }
  };

  const {
    input,
    displayInput,
    displayCursor,
    reverseSearchPrompt,
    cursorPosition,
    setInput,
    setCursorPosition,
    clearInput,
    resetHistory,
    insertAtCursor,
    handleInput,
  } = useEnhancedInput({
    onSubmit: handleInputSubmit,
    onSpecialKey: handleSpecialKey,
    onPasteImage: () => { void pasteClipboardImage(); },
    disabled: isConfirmationActive,
    multiline: true,
  });

  // Ink exits only on a chunk that is exactly "\x03", and hides Ctrl+C from
  // useInput handlers. When the event loop is busy (a slash command just ran),
  // two presses arrive as one chunk "\x03\x03": neither path saw it and the
  // chat stayed open. Read the raw chunk Ink re-emits.
  const { exit: exitApp } = useApp();
  const { internal_eventEmitter: rawInput } = useStdin() as unknown as {
    internal_eventEmitter?: NodeJS.EventEmitter;
  };
  useEffect(() => {
    if (!rawInput) return;
    const onRawInput = (chunk: unknown) => {
      const text = String(chunk);
      if (text.length > 1 && [...text].every((char) => char === '\x03')) exitApp();
    };
    rawInput.on('input', onRawInput);
    return () => { rawInput.removeListener('input', onRawInput); };
  }, [rawInput, exitApp]);

  const [expandedTools, setExpandedTools] = useState(false);

  // Hook up the actual input handling
  useTerminalInput((inputChar: string, key: Key) => {
    // A picker owns the keyboard, including text-editing shortcuts such as Ctrl+J.
    if (showModelSelection) {
      handleModelSelectionNav(key);
      return;
    }
    if (inkControlsEnabled() && key.ctrl && inputChar === 'o') {
      setExpandedTools(open => !open);
      return;
    }
    handleInput(inputChar, key);
  }, !isConfirmationActive);

  // Update command suggestions when input changes
  useEffect(() => {
    handleInputChange(input);
  }, [input]);

  // Load commands from SlashCommandManager
  const commandSuggestions: CommandSuggestion[] = useMemo(() => {
    const slashManager = getSlashCommandManager();
    return slashManager.getCommands().map(cmd => ({
      command: `/${cmd.name}`,
      description: cmd.description
    }));
  }, []);

  // Load models from configuration with fallback to defaults
  const current = agent.getCurrentModel?.();
  const provider = agent.getClient?.().getCurrentProvider?.();
  const [modelList, setModelList] = useState<{ revision: number; notice?: string }>({ revision: 0 });
  // Read again after a refresh.
  const availableModels: ModelOption[] = useMemo(() => menuModels(current, knownModelChoices(), loadModelConfig(), provider),
    [current, provider, modelList.revision]);

  // The menu opens at once on the known list; the provider completes it.
  useEffect(() => {
    if (!showModelSelection) return;
    let closed = false;
    void refreshModelChoices().then(({ notice }) => {
      if (closed) return;
      setModelList((previous) => ({ revision: previous.revision + 1, ...(notice ? { notice } : {}) }));
    }).catch(() => undefined);
    return () => { closed = true; };
  }, [showModelSelection]);
  // A longer list must not move the choice the user is on.
  const selectedName = useRef<string | undefined>(undefined);
  useEffect(() => {
    selectedName.current = availableModels[selectedModelIndex]?.model;
  }, [selectedModelIndex]);
  useEffect(() => {
    const index = availableModels.findIndex((option) => option.model === selectedName.current);
    if (showModelSelection && index >= 0) setSelectedModelIndex(index);
  }, [modelList.revision]);

  const handleDirectCommand = async (input: string): Promise<boolean> => {
    const context: ClientCommandContext = {
      agent,
      chatHistory,
      setChatHistory,
      setIsProcessing,
      setIsStreaming,
      setTokenCount,
      setProcessingTime,
      processingStartTime,
      setInput,
      clearInput,
      resetHistory,
      setShowModelSelection,
      setSelectedModelIndex,
      availableModels,
      processUserMessage: processUserMessage // Using the function defined below
    };

    return await ClientCommandDispatcher.dispatch(input, context);
  };

  const processUserMessage = async (userInput: string) => {
    runningTurn.current = true;
    const mySeq = ++turnSeqRef.current;
    goalInterruptedRef.current = false;
    const userEntry: ChatEntry = {
      type: "user",
      content: userInput,
      timestamp: new Date(),
    };
    setChatHistory((prev) => [...prev, userEntry]);

    // Log user message to interaction logger
    try {
      const il = getInteractionLogger();
      if (il.getCurrentSessionId()) {
        il.logMessage({ role: 'user', content: userInput });
      }
    } catch (e) { logger.debug('Failed to log user message to interaction logger', { error: String(e) }); }

    setIsProcessing(true);
    setCurrentActivity?.('Sending to LLM...');
    // The submit handler already cleared the sent text. A queued turn must
    // preserve whatever draft the user is now editing.

    let fullResponseContent = "";
    try {
      setIsStreaming(true);
      let streamingEntry: ChatEntry | null = null;

      for await (const chunk of agent.processUserMessageStream(userInput, { surface: 'cli' })) {
        switch (chunk.type) {
          case "content":
            if (chunk.content) {
              setCurrentActivity?.('Generating response...');
              fullResponseContent += chunk.content;
              if (!streamingEntry) {
                const newStreamingEntry = {
                  type: "assistant" as const,
                  content: chunk.content,
                  timestamp: new Date(),
                  isStreaming: true,
                };
                setChatHistory((prev) => [...prev, newStreamingEntry]);
                streamingEntry = newStreamingEntry;
              } else if (appendStreamingContent) {
                appendStreamingContent(chunk.content);
              } else {
                setChatHistory((prev) => {
                  const lastIndex = prev.length - 1;
                  const lastEntry = prev[lastIndex];
                  if (lastEntry?.isStreaming) {
                    const updated = [...prev];
                    updated[lastIndex] = { ...lastEntry, content: lastEntry.content + chunk.content };
                    return updated;
                  }
                  return prev;
                });
              }
            }
            break;

          case 'prompt_progress':
            setCurrentActivity?.(formatLocalPromptActivity(chunk.promptProgress?.inputTokens));
            break;
          case "token_count":
            if (chunk.tokenCount !== undefined) {
              setTokenCount(chunk.tokenCount);
            }
            break;

          case "tool_calls":
            if (chunk.toolCalls) {
              const toolNames = chunk.toolCalls.map((tc: any) => tc.function?.name || 'tool').join(', ');
              setCurrentActivity?.(`Executing: ${toolNames}`);
              // Finalize streaming entry with tool calls
              if (finalizeStreamingEntry) {
                finalizeStreamingEntry({ toolCalls: chunk.toolCalls });
              } else {
                setChatHistory((prev) =>
                  prev.map((entry) =>
                    entry.isStreaming
                      ? { ...entry, isStreaming: false, toolCalls: chunk.toolCalls }
                      : entry
                  )
                );
              }
              streamingEntry = null;

              // Log tool calls to interaction logger
              try {
                const il = getInteractionLogger();
                if (il.getCurrentSessionId()) {
                  il.logToolCalls(chunk.toolCalls.map(tc => ({
                    id: tc.id,
                    name: tc.function.name,
                    arguments: JSON.parse(tc.function.arguments || '{}'),
                  })));
                }
              } catch (e) { logger.debug('Failed to log tool calls to interaction logger', { error: String(e) }); }

              // Add ALL tool call entries in one setChatHistory call (avoids N renders)
              const toolCallEntries: ChatEntry[] = chunk.toolCalls.map((toolCall) => ({
                type: "tool_call" as const,
                content: "Executing...",
                timestamp: new Date(),
                toolCall: toolCall,
              }));
              setChatHistory((prev) => [...prev, ...toolCallEntries]);
            }
            break;

          case "tool_result":
            if (chunk.toolCall && chunk.toolResult) {
              setCurrentActivity?.('Processing tool results...');
              // Log tool result to interaction logger
              try {
                const il = getInteractionLogger();
                if (il.getCurrentSessionId()) {
                  il.logToolResult(chunk.toolCall.id, {
                    success: chunk.toolResult.success,
                    output: chunk.toolResult.output?.substring(0, 500),
                    error: chunk.toolResult.error,
                  });
                }
              } catch (e) { logger.debug('Failed to log tool result to interaction logger', { error: String(e) }); }

              // Finalize any streaming entry
              if (finalizeStreamingEntry) {
                finalizeStreamingEntry();
              }

              // Update the specific tool call entry with result
              if (updateToolCallEntry) {
                updateToolCallEntry(chunk.toolCall.id, {
                  type: "tool_result",
                  content: chunk.toolResult?.success
                    ? chunk.toolResult?.output || "Success"
                    : chunk.toolResult?.error || "Error occurred",
                  toolResult: chunk.toolResult,
                });
              } else {
                setChatHistory((prev) =>
                  prev.map((entry) => {
                    if (entry.isStreaming) {
                      return { ...entry, isStreaming: false };
                    }
                    if (
                      entry.type === "tool_call" &&
                      entry.toolCall?.id === chunk.toolCall?.id
                    ) {
                      return {
                        ...entry,
                        type: "tool_result",
                        content: chunk.toolResult?.success
                          ? chunk.toolResult?.output || "Success"
                          : chunk.toolResult?.error || "Error occurred",
                        toolResult: chunk.toolResult,
                      };
                    }
                    return entry;
                  })
                );
              }
              streamingEntry = null;
            }
            break;

          case 'ask_user':
            if (chunk.askUser) {
              if (onAskUser) await onAskUser(chunk.askUser);
              else setChatHistory((prev) => [...prev, { type: 'assistant', content: chunk.askUser!.question, timestamp: new Date() }]);
            }
            break;

          case "done":
            if (!goalInterruptedRef.current && process.env.CODEBUDDY_BELL_ON_COMPLETE === 'true') {
              sendBellNotification({ message: 'Tour terminé' });
            }
            setCurrentActivity?.('');
            if (streamingEntry) {
              if (finalizeStreamingEntry) {
                finalizeStreamingEntry();
              } else {
                setChatHistory((prev) =>
                  prev.map((entry) =>
                    entry.isStreaming ? { ...entry, isStreaming: false } : entry
                  )
                );
              }
            }
            setIsStreaming(false);

            // Log assistant response to interaction logger
            if (fullResponseContent) {
              try {
                const il = getInteractionLogger();
                if (il.getCurrentSessionId()) {
                  il.logMessage({ role: 'assistant', content: fullResponseContent });
                }
              } catch (e) { logger.debug('Failed to log assistant response to interaction logger', { error: String(e) }); }
            }

            // Auto-speak the response if enabled
            const ttsManager = getTTSManager();
            if (ttsManager.getConfig().autoSpeak && fullResponseContent.trim()) {
              // Strip markdown formatting for cleaner speech
              const textToSpeak = fullResponseContent
                .replace(/```[\s\S]*?```/g, '') // Remove code blocks
                .replace(/`[^`]+`/g, '') // Remove inline code
                .replace(/\*\*([^*]+)\*\*/g, '$1') // Bold to plain
                .replace(/\*([^*]+)\*/g, '$1') // Italic to plain
                .replace(/#+\s/g, '') // Remove headers
                .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Links to text
                .replace(/\n+/g, '. ') // Newlines to pauses
                .trim();
              if (textToSpeak) {
                // Fire-and-forget with error handling
                ttsManager.speak(textToSpeak, 'fr').catch(() => {
                  // Errors are emitted via 'error' event, no need to handle here
                });
              }
            }
            break;
        }
      }
    } catch (error) {
      const errorEntry: ChatEntry = {
        type: "assistant",
        content: `Error: ${getErrorMessage(error)}`,
        timestamp: new Date(),
      };
      setChatHistory((prev) => [...prev, errorEntry]);
      setIsStreaming(false);
      setCurrentActivity?.('');
    }

    // Persist the finished turn before a queued message or exit can start (never throws).
    await agent.persistInteractiveSession();

    // A steer arriving after the engine's last safe boundary must still run.
    const unconsumed = agent.getMessageQueue?.().drain() ?? [];
    pendingMessages.current.push(...unconsumed.map(message => message.content));
    setQueuedMessageCount(pendingMessages.current.length);
    runningTurn.current = false;
    setIsStreaming(false);
    setIsProcessing(false);
    setCurrentActivity?.('');
    processingStartTime.current = 0;

    // Goal loop (Ralph loop): judge the finished turn and maybe auto-continue.
    // Failures here must never break a turn — the goal system is advisory.
    try {
      const outcome = await maybeContinueGoalAfterTurn({
        client: agent.getClient(),
        lastResponse: fullResponseContent,
        interrupted: goalInterruptedRef.current,
        // Dev-loop (/loop) gate: only invoked when the goal is verifyGated AND
        // the judge says "done" (see goal-loop.ts). Reuses the headless
        // Verifier bridge so in-session /loop matches `buddy loop`.
        verify: async ({ goal, evidence }) => {
          const { defaultDevLoopVerifier } = await import('../agent/dev-loop/dev-loop.js');
          return defaultDevLoopVerifier({ agent, goal, evidence });
        },
      });
      if (outcome?.message) {
        setChatHistory((prev) => [
          ...prev,
          { type: 'assistant', content: outcome.message!, timestamp: new Date() },
        ]);
      }
      // Skip the continuation if a newer turn started while we were judging —
      // the user's message preempts the loop and gets judged after its turn.
      if (outcome?.continuationPrompt && turnSeqRef.current === mySeq && pendingMessages.current.length === 0) {
        const continuation = outcome.continuationPrompt;
        // /loop --memento : fin de génération ⇒ contexte neuf ; la relance porte le carnet.
        if (outcome.mementoReset) agent.clearChat();
        setTimeout(() => {
          if (turnSeqRef.current === mySeq && !runningTurn.current && pendingMessages.current.length === 0) {
            void processUserMessage(continuation);
          }
        }, 50);
      }
    } catch (error) {
      logger.debug('goal after-turn hook failed', { error: String(error) });
    }
  };


  return {
    expandedTools,
    input,
    displayInput,
    displayCursor,
    reverseSearchPrompt,
    cursorPosition,
    showCommandSuggestions,
    selectedCommandIndex,
    showModelSelection,
    selectedModelIndex,
    showFileAutocomplete,
    selectedFileIndex,
    fileSuggestions,
    commandSuggestions,
    availableModels,
    modelListNotice: modelList.notice,
    agent,
    autoEditEnabled,
    queuedMessageCount,
    busyMode,
    inputNotice,
    handleInputSubmit,
  };
}
