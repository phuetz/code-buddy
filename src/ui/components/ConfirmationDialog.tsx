import { inkControlsEnabled } from '../ink-audit.js';
import { t } from '../../i18n/index.js';
import React, { useState, useCallback } from "react";
import { Box, Text, useInput } from "ink";
import { DiffRenderer } from "./DiffRenderer.js";

interface ConfirmationDialogProps {
  operation: string;
  filename: string;
  onConfirm: (dontAskAgain?: boolean) => void;
  onReject: (feedback?: string) => void;
  showVSCodeOpen?: boolean;
  content?: string; // Optional content to show (file content or command)
}

/** A preview is a diff only when it carries unified-diff markers; a shell command is not. */
const DIFF_LINE = /^(?:@@ |--- |\+\+\+ )/m;
function isDiffPreview(content: string): boolean {
  return DIFF_LINE.test(content);
}

// Memoized options array - stable reference
const CONFIRMATION_OPTION_KEYS = [
  'common.yes',
  'confirmation.session',
  'common.no',
  'confirmation.feedback_option',
] as const;

function ConfirmationDialogInner({
  operation,
  filename,
  onConfirm,
  onReject,
  showVSCodeOpen = false,
  content,
}: ConfirmationDialogProps) {
  const [selectedOption, setSelectedOption] = useState(0);
  const [feedbackMode, setFeedbackMode] = useState(false);
  const [feedback, setFeedback] = useState("");

  // Memoized handlers
  const handleConfirm = useCallback((dontAskAgain: boolean) => {
    onConfirm(dontAskAgain);
  }, [onConfirm]);

  const handleReject = useCallback((message: string) => {
    onReject(message);
  }, [onReject]);

  // Memoized input handler
  const handleInput = useCallback((input: string, key: { return?: boolean; backspace?: boolean; delete?: boolean; ctrl?: boolean; meta?: boolean; upArrow?: boolean; downArrow?: boolean; tab?: boolean; shift?: boolean; escape?: boolean }) => {
    if (feedbackMode) {
      if (key.escape) {
        setFeedbackMode(false);
        setFeedback('');
        return;
      }
      if (key.return) {
        handleReject(feedback.replace(/^\/deny(?:\s+|$)/i, '').trim() || t('confirmation.cancelled'));
        return;
      }
      if (key.backspace || key.delete) {
        setFeedback((prev) => prev.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setFeedback((prev) => prev + input);
      }
      return;
    }

    if (input.startsWith('/') && !key.ctrl && !key.meta) {
      setFeedbackMode(true);
      setFeedback(input);
      return;
    }

    if (key.upArrow || (key.shift && key.tab)) {
      setSelectedOption((prev) => (prev > 0 ? prev - 1 : CONFIRMATION_OPTION_KEYS.length - 1));
      return;
    }

    if (key.downArrow || key.tab) {
      setSelectedOption((prev) => (prev + 1) % CONFIRMATION_OPTION_KEYS.length);
      return;
    }

    const digit = inkControlsEnabled() && !key.ctrl && !key.meta && /^[1-4]$/.test(input);
    if (key.return || digit) {
      const choice = digit ? Number(input) - 1 : selectedOption;
      if (choice === 0) {
        handleConfirm(false);
      } else if (choice === 1) {
        handleConfirm(true);
      } else if (choice === 2) {
        handleReject(t('confirmation.cancelled'));
      } else {
        setFeedbackMode(true);
      }
      return;
    }

    if (key.escape) {
      if (feedbackMode) {
        setFeedbackMode(false);
        setFeedback("");
      } else {
        // Cancel the confirmation when escape is pressed from main confirmation
        handleReject(t('confirmation.cancelled_escape'));
      }
      return;
    }
  }, [feedbackMode, feedback, selectedOption, handleConfirm, handleReject]);

  useInput(handleInput);

  if (feedbackMode) {
    return (
      <Box flexDirection="column" padding={1}>
        <Box flexDirection="column" marginBottom={1}>
          <Text color="gray">
            {t('confirmation.feedback_prompt')}
          </Text>
        </Box>

        <Box
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginTop={1}
        >
          <Text color="gray">❯ </Text>
          <Box flexGrow={1} flexBasis={0} flexDirection="column">
            <Text>{feedback}<Text color="white">█</Text></Text>
          </Box>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {/* Tool use header - styled like chat history */}
      <Box marginTop={1}>
        <Box>
          <Text color="magenta">⏺</Text>
          <Text color="white">
            {" "}
            {operation}({filename})
          </Text>
        </Box>
      </Box>

      <Box marginLeft={2} flexDirection="column">
        <Text color="gray">⎿ {t('confirmation.request')}</Text>

        {showVSCodeOpen && (
          <Box marginTop={1}>
            <Text color="gray">⎿ Opened changes in Visual Studio Code ⧉</Text>
          </Box>
        )}

        {/* Show content preview if provided */}
        {content && (
          <>
            <Text color="gray">⎿ {content.split('\n')[0]}</Text>
            {isDiffPreview(content) ? (
              <Box marginLeft={4} flexDirection="column">
                <DiffRenderer
                  diffContent={content}
                  filename={filename}
                  horizontalInset={10}
                />
              </Box>
            ) : (
              content.split('\n').slice(1).filter((line) => line.trim() !== '').map((line, index) => (
                <Text key={index} color="gray">{'  '}{line}</Text>
              ))
            )}
          </>
        )}
      </Box>

      {/* Confirmation options */}
      <Box flexDirection="column" marginTop={1}>
        <Box marginBottom={1}>
          <Text>{t('confirmation.proceed')}</Text>
        </Box>

        <Box flexDirection="column">
          {CONFIRMATION_OPTION_KEYS.map((key, index) => (
            <Box key={index} paddingLeft={1}>
              <Text
                color={selectedOption === index ? "black" : "white"}
                backgroundColor={selectedOption === index ? "cyan" : undefined}
              >
                {index + 1}. {t(key)}
              </Text>
            </Box>
          ))}
        </Box>

        <Box marginTop={1}>
          <Text color="gray" dimColor>
            ↑↓ navigate • Enter select • Esc cancel
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

// Export memoized component to prevent unnecessary re-renders
const ConfirmationDialog = React.memo(ConfirmationDialogInner);
export default ConfirmationDialog;
