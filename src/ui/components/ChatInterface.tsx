import { formatLocalPromptActivity } from '../../cli/headless-prompt-progress.js';
import React, { useState, useEffect, useRef, useCallback } from "react";
import { Box, Text, DOMElement } from "ink";
import type { CodeBuddyAgent, ChatEntry } from "../../agent/codebuddy-agent.js";
import { useInputHandler } from "../../hooks/use-input-handler.js";
import { SessionBanner } from './SessionBanner.js';
import { StatusBlock } from "./StatusBlock.js";
import { CommandSuggestions } from "./CommandSuggestions.js";
import { FileAutocomplete } from "./FileAutocomplete.js";
import { ModelSelection } from "./ModelSelection.js";
import { SessionResumePicker } from "./SessionResumePicker.js";
import { onSessionPickerRequest } from "../../commands/session-picker-request.js";
import { resumeIntoChat, type ResumableSessionRow } from "../../commands/handlers/resume-handler.js";
import { ChatHistory } from "./ChatHistory.js";
import { TabbedQuestion, type TabbedQuestionProps } from "./TabbedQuestion.js";
import { ChatInput } from "./ChatInput.js";
import { MCPStatus } from "./McpStatus.js";
import ConfirmationDialog from "./ConfirmationDialog.js";
import {
  ConfirmationService,
  ConfirmationOptions,
} from "../../utils/confirmation-service.js";
import ApiKeyInput from "./ApiKeyInput.js";
import { ThemeProvider, useTheme } from "../context/theme-context.js";
import { getErrorMessage } from "../../types/index.js";
import { MiniStatusBar } from "./StatusBar.js";
import { KeyboardHelp, useKeyboardHelp } from "./KeyboardHelp.js";
import { ToastProvider } from "./ToastNotifications.js";
import { getTTSManager } from "../../input/text-to-speech.js";
import { setExitPlanModeUIProvider, resetExitPlanModeUIProvider } from '../../tools/exit-plan-mode-tool.js';
import { renderApprovalPrompt } from '../../tools/exit-plan-mode-readline-provider.js';
import { setAskHumanInkProvider } from '../../tools/ask-human-tool.js';
import { setInkQuestionUIProvider } from '../../tools/ask-user-question-tool.js';
import { runInteractiveShell } from '../interactive-shell-handoff.js';
import type { StreamingChunk } from '../../agent/types.js';
import {
  announceToScreenReader,
  useAccessibilitySettings,
  useKeyboardShortcuts,
} from "../utils/accessibility.js";

interface ChatInterfaceProps {
  agent?: CodeBuddyAgent;
  initialMessage?: string;
  /** History of a resumed session, shown before the first new turn. */
  initialHistory?: ChatEntry[];
}

type QuestionPrompt = Omit<TabbedQuestionProps, 'onAnswer' | 'onCancel'>;

// Main chat component that handles input when agent is available
function ChatInterfaceWithAgent({
  agent,
  initialMessage,
  initialHistory,
}: {
  agent: CodeBuddyAgent;
  initialMessage?: string;
  initialHistory?: ChatEntry[];
}) {
  const { colors } = useTheme();
  const { settings } = useAccessibilitySettings();
  const [chatHistory, setChatHistory] = useState<ChatEntry[]>(() => initialHistory ?? []);
  const [isProcessing, setIsProcessing] = useState(false);
  const [processingTime, setProcessingTime] = useState(0);
  const [tokenCount, setTokenCount] = useState(0);
  const [isStreaming, setIsStreaming] = useState(false);
  const [currentActivity, setCurrentActivity] = useState<string>('');
  const [confirmationOptions, setConfirmationOptions] =
    useState<ConfirmationOptions | null>(null);
  const [pendingQuestion, setPendingQuestion] = useState<(TabbedQuestionProps & { id: number }) | null>(null);
  const activeQuestion = useRef<((answer: string | null | undefined) => void) | null>(null);
  const nextQuestionId = useRef(0);
  const [resumeRows, setResumeRows] = useState<ResumableSessionRow[] | null>(null);
  const [_sessionStartTime] = useState(new Date());
  const scrollRef = useRef<DOMElement>(null);
  const processingStartTime = useRef<number>(0);

  const confirmationService = ConfirmationService.getInstance();
  const keyboardHelp = useKeyboardHelp();

  const requestQuestion = useCallback((prompt: QuestionPrompt, timeout?: number) => {
    return new Promise<string | null | undefined>((resolve) => {
      if (activeQuestion.current) { resolve(null); return; }
      const finish = (answer: string | null | undefined) => {
        if (activeQuestion.current !== finish) return;
        clearTimeout(timer);
        activeQuestion.current = null;
        setPendingQuestion(null);
        resolve(answer);
      };
      const timer = timeout === undefined ? undefined : setTimeout(() => finish(undefined), timeout * 1000);
      activeQuestion.current = finish;
      setPendingQuestion({ ...prompt, id: ++nextQuestionId.current, onAnswer: finish, onCancel: () => finish(null) });
    });
  }, []);

  useEffect(() => {
    setExitPlanModeUIProvider({
      isAvailable: () => true,
      requestApproval: async ({ planPath, input }) => {
        const summary = renderApprovalPrompt(planPath, input);
        setChatHistory((prev) => [...prev, { type: 'assistant', content: summary, timestamp: new Date() }]);
        const answer = await requestQuestion({
          question: 'Approve and exit plan mode?',
          options: ['Approve', 'Reject'],
        });
        return answer === null ? { approved: false, reason: 'Question cancelled' } : { approved: answer === 'Approve' };
      },
    });
    setAskHumanInkProvider(({ question, options }, timeout) => requestQuestion({ question, options: options ?? [] }, timeout));
    setInkQuestionUIProvider({
      isAvailable: () => true,
      ask: async ({ questions }) => {
        const answers: Record<string, string> = {};
        for (const [index, item] of questions.entries()) {
          const answer = await requestQuestion({
            question: questions.length > 1 ? `[${index + 1}/${questions.length}] ${item.question}` : item.question,
            options: item.options.map(option => option.label),
            details: item.options.map(option => [option.description, option.preview].filter(Boolean).join('\n')),
            multiSelect: item.multiSelect,
          }, 300);
          if (answer === null) throw new Error('Question cancelled');
          if (answer === undefined) throw new Error('Question timed out');
          answers[item.header] = answer;
        }
        return answers;
      },
    });
    return () => {
      activeQuestion.current?.(null);
      resetExitPlanModeUIProvider();
      setAskHumanInkProvider(null);
      setInkQuestionUIProvider(null);
    };
  }, [requestQuestion]);

  // Help overlay now triggered via /help command (? removed — it interfered with typing)

  // Keyboard shortcuts with accessibility support
  useKeyboardShortcuts([
    {
      keys: ['ctrl', 'h'],
      description: 'Show help',
      handler: () => {
        // This would trigger help display
        announceToScreenReader('Opening help', 'polite');
      },
      enabled: !confirmationOptions && !isProcessing,
    },
    {
      keys: ['ctrl', '/'],
      description: 'Toggle accessibility settings',
      handler: () => {
        announceToScreenReader('Accessibility settings', 'polite');
      },
      enabled: !confirmationOptions,
    },
  ]);

  // Optimized update functions to avoid O(n²) array spreading on each streaming chunk
  // These use indexed updates instead of mapping the entire array
  const appendStreamingContent = useCallback((content: string) => {
    setChatHistory((prev) => {
      const lastIndex = prev.length - 1;
      const lastEntry = prev[lastIndex];
      if (lastEntry?.isStreaming) {
        // Create new array with only the last element changed
        const updated = [...prev];
        updated[lastIndex] = { ...lastEntry, content: lastEntry.content + content };
        return updated;
      }
      return prev;
    });
  }, []);

  const finalizeStreamingEntry = useCallback((updates?: Partial<ChatEntry>) => {
    setChatHistory((prev) => {
      const lastIndex = prev.length - 1;
      const lastEntry = prev[lastIndex];
      if (lastEntry?.isStreaming) {
        const updated = [...prev];
        updated[lastIndex] = { ...lastEntry, isStreaming: false, ...updates };
        return updated;
      }
      return prev;
    });
  }, []);

  const updateToolCallEntry = useCallback((toolCallId: string, updates: Partial<ChatEntry>) => {
    setChatHistory((prev) => {
      const index = prev.findIndex(
        (entry) => entry.type === "tool_call" && entry.toolCall?.id === toolCallId
      );
      const target = prev[index];
      if (index !== -1 && target) {
        const updated = [...prev];
        updated[index] = { ...target, ...updates };
        return updated;
      }
      return prev;
    });
  }, []);

  const {
    input,
    displayInput,
    displayCursor,
    reverseSearchPrompt,
    expandedTools,
    showCommandSuggestions,
    selectedCommandIndex,
    showModelSelection,
    selectedModelIndex,
    showFileAutocomplete,
    selectedFileIndex,
    fileSuggestions,
    commandSuggestions,
    availableModels,
    modelListNotice,
    autoEditEnabled,
    queuedMessageCount,
    busyMode,
    inputNotice,
    handleInputSubmit,
  } = useInputHandler({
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
    isConfirmationActive: !!confirmationOptions || !!pendingQuestion || keyboardHelp.isVisible || !!resumeRows,
    appendStreamingContent,
    finalizeStreamingEntry,
    updateToolCallEntry,
    onAskUser: handleAgentQuestion,
  });

  async function handleAgentQuestion(question: NonNullable<StreamingChunk['askUser']>): Promise<void> {
    setChatHistory((prev) => [...prev, { type: 'assistant', content: question.question, timestamp: new Date() }]);
    const answer = await requestQuestion({ question: question.question, options: question.options });
    if (answer == null) return;
    setChatHistory((prev) => [...prev, { type: 'user', content: answer, timestamp: new Date() }]);
    if (question.interactiveShell) {
      if (answer === 'Yes, open interactive shell') {
        const result = await runInteractiveShell(question.interactiveShell.initialCommand);
        setChatHistory((prev) => [...prev, {
          type: 'assistant', content: result.output || result.error || '', timestamp: new Date(),
        }]);
      }
    } else {
      setTimeout(() => handleInputSubmit(answer), 50);
    }
  }

  useEffect(() => {
    // Announce to screen readers
    if (settings.screenReader) {
      announceToScreenReader(
        'Code Buddy started. Chat interface ready. Type /help for commands.',
        'polite'
      );
    }
  }, [settings.screenReader]);

  // Process initial message if provided (streaming for faster feedback)
  useEffect(() => {
    if (initialMessage && agent) {
      const userEntry: ChatEntry = {
        type: "user",
        content: initialMessage,
        timestamp: new Date(),
      };
      setChatHistory((prev) => [...prev, userEntry]);

      const processInitialMessage = async () => {
        setIsProcessing(true);
        setIsStreaming(true);
        setCurrentActivity('Sending to LLM...');

        try {
          let streamingEntry: ChatEntry | null = null;
          for await (const chunk of agent.processUserMessageStream(initialMessage, {
            surface: 'cli',
          })) {
            switch (chunk.type) {
              case "reasoning":
                setCurrentActivity('Reasoning...');
                if (chunk.reasoning) {
                  // Handle reasoning/thinking content
                  setChatHistory((prev) => {
                    const last = prev[prev.length - 1];
                    if (last?.type === 'reasoning' && last.isStreaming) {
                      const updated = [...prev];
                      updated[prev.length - 1] = { ...last, content: last.content + chunk.reasoning };
                      return updated;
                    }
                    return [...prev, {
                      type: 'reasoning' as const,
                      content: chunk.reasoning!,
                      timestamp: new Date(),
                      isStreaming: true,
                    }];
                  });
                }
                break;
              case "content":
                setCurrentActivity('Generating response...');
                if (chunk.content) {
                  // Finalize any streaming reasoning entry
                  setChatHistory((prev) => {
                    const last = prev[prev.length - 1];
                    if (last?.type === 'reasoning' && last.isStreaming) {
                      const updated = [...prev];
                      updated[prev.length - 1] = { ...last, isStreaming: false };
                      return updated;
                    }
                    return prev;
                  });

                  if (!streamingEntry) {
                    // First chunk - add new streaming entry
                    const newStreamingEntry = {
                      type: "assistant" as const,
                      content: chunk.content,
                      timestamp: new Date(),
                      isStreaming: true,
                    };
                    setChatHistory((prev) => [...prev, newStreamingEntry]);
                    streamingEntry = newStreamingEntry;
                  } else {
                    // Subsequent chunks - use optimized append (avoids O(n²) mapping)
                    appendStreamingContent(chunk.content);
                  }
                }
                break;
              case 'prompt_progress':
                setCurrentActivity(formatLocalPromptActivity(chunk.promptProgress?.inputTokens));
                break;
              case "token_count":
                if (chunk.tokenCount !== undefined) {
                  setTokenCount(chunk.tokenCount);
                }
                break;
              case "tool_calls":
                if (chunk.toolCalls) {
                  const toolNames = chunk.toolCalls.map((tc: any) => tc.function?.name || 'tool').join(', ');
                  setCurrentActivity(`Executing: ${toolNames}`);
                  // Finalize streaming entry with tool calls
                  finalizeStreamingEntry({ toolCalls: chunk.toolCalls });
                  streamingEntry = null;

                  // Add individual tool call entries to show tools are being executed
                  const toolCallEntries = chunk.toolCalls.map((toolCall) => ({
                    type: "tool_call" as const,
                    content: "Executing...",
                    timestamp: new Date(),
                    toolCall: toolCall,
                  }));
                  setChatHistory((prev) => [...prev, ...toolCallEntries]);
                }
                break;
              case "tool_stream":
                if (chunk.toolStreamData) {
                  const { toolCallId, toolName, delta } = chunk.toolStreamData;
                  // Update the tool_call entry with streaming output
                  setChatHistory((prev) => {
                    const idx = prev.findIndex(
                      (e) => e.type === 'tool_call' && e.toolCall?.id === toolCallId
                    );
                    const existing = idx !== -1 ? prev[idx] : undefined;
                    if (existing) {
                      const updated = [...prev];
                      updated[idx] = {
                        ...existing,
                        content: (existing.content === 'Executing...' ? '' : existing.content) + delta,
                        isStreaming: true,
                      };
                      return updated;
                    }
                    return prev;
                  });
                }
                break;
              case "tool_result":
                setCurrentActivity('Processing tool results...');
                if (chunk.toolCall && chunk.toolResult) {
                  // Finalize any streaming entry
                  finalizeStreamingEntry();

                  // Update the specific tool call entry using optimized update
                  updateToolCallEntry(chunk.toolCall.id, {
                    type: "tool_result",
                    content: chunk.toolResult?.success
                      ? chunk.toolResult?.output || "Success"
                      : chunk.toolResult?.error || "Error occurred",
                    toolResult: chunk.toolResult,
                  });
                  streamingEntry = null;
                }
                break;
              case "plan_progress":
                if (chunk.planProgress) {
                  const { taskId, status, total, completed, message } = chunk.planProgress;
                  const progressText = message || `Task ${taskId}: ${status} (${completed}/${total})`;
                  setChatHistory((prev) => [...prev, {
                    type: 'plan_progress' as const,
                    content: progressText,
                    timestamp: new Date(),
                  }]);
                }
                break;
              case "steer":
                if (chunk.steer) {
                  setChatHistory((prev) => [...prev, {
                    type: 'user' as const,
                    content: `[${chunk.steer!.source}] ${chunk.steer!.content}`,
                    timestamp: new Date(),
                  }]);
                }
                break;
              case "ask_user":
                if (chunk.askUser) await handleAgentQuestion(chunk.askUser);
                break;
              case "done":
                setCurrentActivity('');
                if (streamingEntry) {
                  finalizeStreamingEntry();
                }
                setIsStreaming(false);

                // Auto-speak the response if TTS autoSpeak is enabled
                try {
                  const ttsManager = getTTSManager();
                  if (ttsManager.getConfig().autoSpeak) {
                    // Get the accumulated response content from the last assistant entry
                    setChatHistory((prev) => {
                      const lastAssistant = [...prev].reverse().find(e => e.type === 'assistant');
                      if (lastAssistant?.content?.trim()) {
                        const textToSpeak = lastAssistant.content
                          .replace(/```[\s\S]*?```/g, '')
                          .replace(/`[^`]+`/g, '')
                          .replace(/\*\*([^*]+)\*\*/g, '$1')
                          .replace(/\*([^*]+)\*/g, '$1')
                          .replace(/#+\s/g, '')
                          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                          .replace(/\n+/g, '. ')
                          .trim();
                        if (textToSpeak) {
                          ttsManager.speak(textToSpeak).catch(() => {});
                        }
                      }
                      return prev; // No mutation
                    });
                  }
                } catch (_error) {
                  // TTS not available — ignore
                }
                break;
            }
          }
        } catch (error) {
          const errorMessage = getErrorMessage(error);
          const errorEntry: ChatEntry = {
            type: "assistant",
            content: `Error: ${errorMessage}`,
            timestamp: new Date(),
          };
          setChatHistory((prev) => [...prev, errorEntry]);
          setIsStreaming(false);

          // Announce errors to screen readers
          if (settings.screenReader) {
            announceToScreenReader(`Error occurred: ${errorMessage}`, 'assertive');
          }
        }

        await agent.persistInteractiveSession();
        setIsProcessing(false);
        processingStartTime.current = 0;
      };

      processInitialMessage();
    }
  }, [initialMessage, agent]);

  // Sélecteur de /resume : le dispatcher demande l'ouverture par ce canal.
  useEffect(() => onSessionPickerRequest(setResumeRows), []);

  useEffect(() => {
    const handleConfirmationRequest = (options: ConfirmationOptions) => {
      setConfirmationOptions(options);
    };

    confirmationService.on("confirmation-requested", handleConfirmationRequest);

    return () => {
      confirmationService.off(
        "confirmation-requested",
        handleConfirmationRequest
      );
      confirmationService.resetSession();
    };
  }, [confirmationService]);

  useEffect(() => {
    if (!isProcessing && !isStreaming) {
      setProcessingTime(0);
      return;
    }

    if (processingStartTime.current === 0) {
      processingStartTime.current = Date.now();
    }

    const interval = setInterval(() => {
      setProcessingTime(
        Math.floor((Date.now() - processingStartTime.current) / 1000)
      );
    }, 1000);

    return () => clearInterval(interval);
  }, [isProcessing, isStreaming]);

  const handleConfirmation = (dontAskAgain?: boolean) => {
    if (!confirmationOptions) return;
    confirmationService.confirmOperation(true, dontAskAgain, confirmationOptions.requestId);
    setConfirmationOptions(null);

    // Announce to screen readers
    if (settings.screenReader) {
      announceToScreenReader('Operation confirmed', 'polite');
    }
  };

  const handleRejection = (feedback?: string) => {
    if (!confirmationOptions) return;
    confirmationService.rejectOperation(feedback, confirmationOptions.requestId);
    setConfirmationOptions(null);

    // Reset processing states when operation is cancelled
    setIsProcessing(false);
    setIsStreaming(false);
    setTokenCount(0);
    setProcessingTime(0);
    processingStartTime.current = 0;

    // Announce to screen readers
    if (settings.screenReader) {
      announceToScreenReader('Operation cancelled', 'polite');
    }
  };

  return (
    <Box flexDirection="column" paddingX={2}>
      {chatHistory.length === 0 && !confirmationOptions && (
        <Box flexDirection="column" marginBottom={1}>
          {process.env.CODEBUDDY_SESSION_BANNER === 'true' ? <SessionBanner agent={agent} /> : <Text bold color={colors.primary}>Code Buddy</Text>}
          <Text color={colors.textMuted} wrap="truncate-middle">{process.cwd()}</Text>
          <Text color={colors.textMuted}>Ask a question or describe a change. /help commands · /model choose a model</Text>
        </Box>
      )}

      <Box flexDirection="column" ref={scrollRef}>
        <ChatHistory
          entries={chatHistory}
          expandedTools={expandedTools}
          isConfirmationActive={!!confirmationOptions}
        />
      </Box>

      {/* Show tabbed question if one is pending */}
      {pendingQuestion && !confirmationOptions && (
        <TabbedQuestion key={pendingQuestion.id} {...pendingQuestion} />
      )}

      {/* Show confirmation dialog if one is pending */}
      {confirmationOptions && (
        <ConfirmationDialog
          operation={confirmationOptions.operation}
          filename={confirmationOptions.filename}
          showVSCodeOpen={confirmationOptions.showVSCodeOpen}
          content={confirmationOptions.content}
          onConfirm={handleConfirmation}
          onReject={handleRejection}
        />
      )}

      {resumeRows && !confirmationOptions && !pendingQuestion && (
        <SessionResumePicker
          rows={resumeRows}
          onSelect={(id) => {
            setResumeRows(null);
            void resumeIntoChat(agent, id, setChatHistory).then((outcome) => { if (outcome.kind === 'resumed') setTokenCount(0); });
          }}
          onCancel={() => setResumeRows(null)}
        />
      )}

      {!confirmationOptions && !pendingQuestion && !keyboardHelp.isVisible && !resumeRows && (
        <>
          <StatusBlock
            isActive={isProcessing || isStreaming}
            processingTime={processingTime}
            tokenCount={tokenCount}
            activity={currentActivity}
          />

          {inputNotice && <Text color={colors.info}>{inputNotice}</Text>}
          {queuedMessageCount > 0 && <Text color={colors.info}>{queuedMessageCount} message(s) queued · sent after the current reply</Text>}
          <ChatInput
            reverseSearchPrompt={reverseSearchPrompt}
            input={displayInput}
            cursorPosition={displayCursor}
            isProcessing={isProcessing}
            isStreaming={isStreaming}
            mode={agent.getMode()}
          />

          <Text color={colors.textMuted} dimColor>
            {isProcessing || isStreaming ? `Enter ${busyMode ?? 'queue'}` : 'Enter send'} · Ctrl+J newline · Ctrl+V image · Esc cancel · Ctrl+C quit
          </Text>

          <Box flexDirection="row" flexWrap="wrap" marginTop={1} justifyContent="space-between">
            <Box flexDirection="row" flexWrap="wrap">
              <Box marginRight={2}>
                <Text color={colors.primary}>
                  {autoEditEnabled ? "Edits: automatic" : "Edits: ask first"}
                </Text>
                <Text color={colors.textMuted} dimColor>
                  {" "}
                  (shift + tab)
                </Text>
              </Box>
              <MCPStatus />
            </Box>
            <Box>
              <MiniStatusBar
                advisorCosts={agent.getAdvisorCostBreakdown?.()}
                tokenCount={tokenCount}
                cost={process.env.CODEBUDDY_FOOTER_COST_CONTEXT === 'true' ? agent.getSessionCost() : undefined}
                contextPercent={process.env.CODEBUDDY_FOOTER_COST_CONTEXT === 'true' ? agent.getContextStats().usagePercent : undefined}
                modelName={agent.getCurrentModel()}
                providerName={agent.getClient().getProviderName()}
                mode={agent.getMode()}
                yolo={agent.isYoloModeEnabled()}
              />
            </Box>
          </Box>

          <CommandSuggestions
            suggestions={commandSuggestions}
            input={input}
            selectedIndex={selectedCommandIndex}
            isVisible={showCommandSuggestions}
          />

          <FileAutocomplete
            input={input}
            visible={showFileAutocomplete}
            selectedIndex={selectedFileIndex}
            suggestions={fileSuggestions}
          />

          <ModelSelection
            models={availableModels}
            selectedIndex={selectedModelIndex}
            isVisible={showModelSelection}
            currentModel={agent.getCurrentModel()}
            {...(modelListNotice ? { notice: modelListNotice } : {})}
          />
        </>
      )}

      {/* Keyboard Help Overlay - Toggle with ? */}
      <KeyboardHelp
        isVisible={keyboardHelp.isVisible}
        onClose={keyboardHelp.hide}
      />
    </Box>
  );
}

// Inner component that handles API key input or chat interface
function ChatInterfaceInner({
  agent,
  initialMessage,
  initialHistory,
}: ChatInterfaceProps) {
  const [currentAgent, setCurrentAgent] = useState<CodeBuddyAgent | null>(
    agent || null
  );

  const handleApiKeySet = (newAgent: CodeBuddyAgent) => {
    setCurrentAgent(newAgent);
  };

  if (!currentAgent) {
    return <ApiKeyInput onApiKeySet={handleApiKeySet} />;
  }

  return (
    <ChatInterfaceWithAgent
      agent={currentAgent}
      initialMessage={initialMessage}
      initialHistory={initialHistory}
    />
  );
}

// Main component wrapped with ThemeProvider and ToastProvider
export default function ChatInterface({
  agent,
  initialMessage,
  initialHistory,
}: ChatInterfaceProps) {
  return (
    <ThemeProvider>
      <ToastProvider>
        <ChatInterfaceInner agent={agent} initialMessage={initialMessage} initialHistory={initialHistory} />
      </ToastProvider>
    </ThemeProvider>
  );
}
