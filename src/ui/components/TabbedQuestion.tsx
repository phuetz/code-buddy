import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';

export interface TabbedQuestionProps {
  /** The question to display */
  question: string;
  /** Available options */
  options: string[];
  details?: string[];
  multiSelect?: boolean;
  /** Called when user selects an option or types a custom answer */
  onAnswer: (answer: string) => void;
  onCancel?: () => void;
}

/**
 * Multi-choice question component with Tab/arrow navigation
 * and an "Other" option for free-text input.
 */
export function TabbedQuestion({ question, options, details, multiSelect, onAnswer, onCancel }: TabbedQuestionProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isOther, setIsOther] = useState(options.length === 0);
  const [otherText, setOtherText] = useState('');
  const [checked, setChecked] = useState<number[]>([]);

  const allOptions = [...options, 'Other'];
  const selectedLabels = options.filter((_, index) => checked.includes(index));

  useInput((input, key) => {
    if (isOther) {
      if (key.return) {
        const answer = [...selectedLabels, otherText.trim()].filter(Boolean).join(', ');
        if (answer) onAnswer(answer);
        return;
      }
      if (key.escape) {
        if (options.length === 0) onCancel?.();
        else setIsOther(false);
        return;
      }
      if (key.backspace || key.delete) {
        setOtherText(prev => prev.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setOtherText(prev => prev + input);
      }
      return;
    }

    if (key.escape) {
      onCancel?.();
    } else if (key.tab || key.downArrow) {
      setSelectedIndex(prev => (prev + 1) % allOptions.length);
    } else if (key.upArrow) {
      setSelectedIndex(prev => (prev - 1 + allOptions.length) % allOptions.length);
    } else if (multiSelect && input === ' ' && selectedIndex < options.length) {
      setChecked(prev => prev.includes(selectedIndex)
        ? prev.filter(index => index !== selectedIndex) : [...prev, selectedIndex]);
    } else if (key.return) {
      if (selectedIndex === options.length) {
        // "Other" selected
        setIsOther(true);
      } else {
        const answer = selectedLabels.length ? selectedLabels.join(', ') : options[selectedIndex];
        if (answer !== undefined) {
          onAnswer(answer);
        }
      }
    }
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color="cyan">{question}</Text>
      {options.length > 0 && <Box flexDirection="column" marginTop={1} marginLeft={2}>
        {allOptions.map((option, idx) => (
          <Box key={idx} flexDirection="column">
            <Text color={idx === selectedIndex ? 'green' : 'white'}>
              {idx === selectedIndex ? '> ' : '  '}
              {multiSelect && idx < options.length ? (checked.includes(idx) ? '[x] ' : '[ ] ') : ''}{option}
            </Text>
            {details?.[idx] && <Text dimColor>{details[idx]}</Text>}
          </Box>
        ))}
      </Box>}
      {isOther && (
        <Box marginTop={1} marginLeft={2}>
          <Text color="yellow">Your answer: </Text>
          <Text>{otherText}</Text>
          <Text color="gray">█</Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text dimColor color="gray">
          {isOther ? 'Enter to submit the answer' : multiSelect
            ? 'Tab/arrows to navigate, Space to toggle, Enter to submit'
            : 'Tab/arrows to navigate, Enter to select'}
          {isOther && options.length ? ', Esc to go back' : onCancel ? ', Esc to cancel' : ''}
        </Text>
      </Box>
    </Box>
  );
}
