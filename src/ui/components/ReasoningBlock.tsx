import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { useTheme } from '../context/theme-context.js';
import { MaxSizedBox } from '../shared/max-sized-box.js';

interface ReasoningBlockProps {
  content: string;
  isStreaming?: boolean;
  maxHeight?: number;
  maxWidth?: number;
}

/**
 * Collapsible block that displays model reasoning/thinking content.
 * Shows a dimmed "Thinking..." header with the reasoning text below.
 * Can be toggled with 't' key when not in streaming mode.
 */
export function ReasoningBlock({
  content,
  isStreaming = false,
  maxHeight,
  maxWidth,
}: ReasoningBlockProps) {
  const { colors } = useTheme();
  const [collapsed, setCollapsed] = useState(false);

  useInput((input) => {
    if (input === 't' && !isStreaming) {
      setCollapsed(prev => !prev);
    }
  });

  const lines = content.split('\n');
  const previewLength = 2;
  const hasMore = lines.length > previewLength;

  // Modern collapse symbols
  const arrowSymbol = collapsed ? '⏵' : '⏷';
  const hasHeightCap = typeof maxHeight === 'number' && maxHeight > 0;
  const showStreamingCursor = isStreaming && (!hasHeightCap || maxHeight! >= 3);
  const bodyMaxHeight = hasHeightCap
    ? Math.max(1, maxHeight! - (showStreamingCursor ? 2 : 1))
    : undefined;
  const bodyMaxWidth =
    typeof maxWidth === 'number' && maxWidth > 0
      ? Math.max(1, maxWidth - 1)
      : undefined;

  return (
    <Box flexDirection="column" marginTop={1} marginBottom={hasHeightCap ? 0 : 1}>
      {(!hasHeightCap || maxHeight! >= 2) && (
        <Box flexDirection="row" alignItems="center">
          <Text color={colors.textMuted} bold>
            {arrowSymbol} 🧠 Thinking{isStreaming ? '...' : ` (${lines.length} lines)`}
          </Text>
          {!isStreaming && hasMore && (
            <Text color={colors.textMuted} dimColor>
              {' '}• [press <Text color={colors.accent}>t</Text> to {collapsed ? 'expand' : 'collapse'}]
            </Text>
          )}
        </Box>
      )}
      {!collapsed && (
        <Box paddingLeft={1} flexDirection="column" marginTop={hasHeightCap ? 0 : 1}>
          <MaxSizedBox maxHeight={bodyMaxHeight} maxWidth={bodyMaxWidth}>
            {lines.map((line, idx) => (
              <Box key={idx} flexDirection="row">
                <Text color={colors.border}>┊ </Text>
                <Text color={colors.textMuted} italic>
                  {line}
                </Text>
              </Box>
            ))}
          </MaxSizedBox>
          {showStreamingCursor && (
            <Box flexDirection="row">
              <Text color={colors.border}>┊ </Text>
              <Text color={colors.accent}>▋</Text>
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
}

