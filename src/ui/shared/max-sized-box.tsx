import React from 'react';
import { Box, Text, useStdout } from 'ink';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';

export interface MaxSizedBoxProps {
  maxHeight?: number;
  maxWidth?: number;
  overflowDirection?: 'head' | 'tail';
  children: React.ReactNode;
  [key: string]: unknown;
}

// Match CSI ANSI sequences (colors, styles, cursor visibility)
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1B\[[0-9;?]*[a-zA-Z]/g;

function truncateVisibleWidth(text: string, maxWidth?: number): string {
  if (maxWidth === undefined || !Number.isFinite(maxWidth) || maxWidth <= 0) {
    return text;
  }
  if (stringWidth(text) <= maxWidth) {
    return text;
  }
  if (maxWidth === 1) {
    return '…';
  }

  const targetWidth = maxWidth - 1;
  let currentWidth = 0;
  let index = 0;
  let sawAnsi = false;
  let result = '';

  while (index < text.length && currentWidth < targetWidth) {
    ANSI_PATTERN.lastIndex = index;
    const match = ANSI_PATTERN.exec(text);
    if (match && match.index === index) {
      sawAnsi = true;
      result += match[0];
      index += match[0].length;
      continue;
    }
    const codePoint = text.codePointAt(index);
    const char = codePoint !== undefined ? String.fromCodePoint(codePoint) : text[index]!;
    const charWidth = Math.max(1, stringWidth(char));
    if (currentWidth + charWidth > targetWidth) {
      break;
    }
    result += char;
    currentWidth += charWidth;
    index += char.length;
  }

  return `${result}…${sawAnsi ? '\x1b[0m' : ''}`;
}

function wrapLineToVisualLines(line: string, maxWidth?: number): string[] {
  if (maxWidth === undefined || !Number.isFinite(maxWidth) || maxWidth <= 0) {
    return [line];
  }
  if (line.length === 0 || stringWidth(line) <= maxWidth) {
    return [line];
  }

  const wrapped = wrapAnsi(line, maxWidth, {
    hard: true,
    trim: true,
  });
  const visualLines = wrapped.split('\n');
  return visualLines.map((vLine) =>
    stringWidth(vLine) > maxWidth ? truncateVisibleWidth(vLine, maxWidth) : vLine
  );
}

function extractPlainTextFromChildren(children: React.ReactNode): string | null {
  if (children === null || children === undefined || typeof children === 'boolean') {
    return '';
  }
  if (typeof children === 'string' || typeof children === 'number') {
    return String(children);
  }
  if (Array.isArray(children)) {
    const parts: string[] = [];
    for (const item of children) {
      const extracted = extractPlainTextFromChildren(item);
      if (extracted === null) {
        return null;
      }
      parts.push(extracted);
    }
    return parts.join('');
  }
  return null;
}

function flattenToLineNodes(
  node: React.ReactNode,
  effectiveWidth: number | undefined,
  enforceBoxWidth: boolean,
  keyPrefix = 'msb'
): React.ReactNode[] {
  if (node === null || node === undefined || typeof node === 'boolean') {
    return [];
  }

  if (typeof node === 'string' || typeof node === 'number') {
    const rawLines = String(node).split('\n');
    const visualLines = rawLines.flatMap((line) => wrapLineToVisualLines(line, effectiveWidth));
    return visualLines.map((line, idx) => (
      <Text key={`${keyPrefix}-str-${idx}`}>{line}</Text>
    ));
  }

  if (Array.isArray(node)) {
    const acc: React.ReactNode[] = [];
    node.forEach((child, idx) => {
      acc.push(
        ...flattenToLineNodes(child, effectiveWidth, enforceBoxWidth, `${keyPrefix}-${idx}`)
      );
    });
    return acc;
  }

  if (React.isValidElement(node)) {
    const element = node as React.ReactElement<{
      children?: React.ReactNode;
      flexDirection?: string;
      [key: string]: unknown;
    }>;

    if (element.type === React.Fragment) {
      return flattenToLineNodes(
        element.props.children,
        effectiveWidth,
        enforceBoxWidth,
        `${keyPrefix}-frag`
      );
    }

    if (element.type === Text) {
      const plainText = extractPlainTextFromChildren(element.props.children);
      if (plainText !== null) {
        const normalized = plainText.replace(/\n+$/, '');
        const rawLines = normalized.split('\n');
        const rawWrap = (element.props as { wrap?: unknown }).wrap;
        const wrapMode = typeof rawWrap === 'string' ? rawWrap : 'wrap';
        const visualLines = rawLines.flatMap((line) =>
          wrapMode.startsWith('truncate')
            ? [truncateVisibleWidth(line, effectiveWidth)]
            : wrapLineToVisualLines(line, effectiveWidth)
        );
        const { children: _ignored, ...restProps } = element.props;
        return visualLines.map((line, idx) => (
          <Text key={`${keyPrefix}-txt-${idx}`} {...restProps}>
            {line}
          </Text>
        ));
      }
      return [React.cloneElement(element, { key: `${keyPrefix}-txt-el` })];
    }

    if (element.type === Box) {
      const dir = element.props.flexDirection;
      if (dir === 'row' || dir === 'row-reverse') {
        if (effectiveWidth !== undefined) {
          const rowPlain = extractPlainTextFromChildren(element.props.children);
          if (rowPlain !== null) {
            const visualLines = wrapLineToVisualLines(rowPlain, effectiveWidth);
            return visualLines.map((vLine, idx) => (
              <Text key={`${keyPrefix}-row-txt-${idx}`}>{vLine}</Text>
            ));
          }

          const rowChildren = React.Children.toArray(element.props.children);
          if (rowChildren.length > 0) {
            const childTexts = rowChildren.map((child) => {
              if (typeof child === 'string' || typeof child === 'number') {
                return String(child);
              }
              if (
                React.isValidElement<{ children?: React.ReactNode }>(child) &&
                child.type === Text
              ) {
                return extractPlainTextFromChildren(child.props.children);
              }
              return null;
            });

            if (childTexts.every((t): t is string => t !== null)) {
              const prefixTexts = childTexts.slice(0, -1);
              const lastText = childTexts[childTexts.length - 1] ?? '';
              const prefixWidth = prefixTexts.reduce((sum, t) => sum + stringWidth(t), 0);
              const availableLastWidth = Math.max(1, effectiveWidth - prefixWidth);
              const lastChild = rowChildren[rowChildren.length - 1];
              const lastWrapProp =
                React.isValidElement<{ wrap?: string }>(lastChild) &&
                typeof lastChild.props.wrap === 'string'
                  ? lastChild.props.wrap
                  : 'wrap';
              const wrappedLast = lastWrapProp.startsWith('truncate')
                ? [truncateVisibleWidth(lastText, availableLastWidth)]
                : wrapLineToVisualLines(lastText, availableLastWidth);

              const prefixNodes = rowChildren.slice(0, -1);
              return wrappedLast.map((chunk, chunkIdx) => {
                const clonedLast = React.isValidElement<{ children?: React.ReactNode }>(lastChild)
                  ? React.cloneElement(lastChild, { key: 'last' }, chunk)
                  : chunk;
                return React.cloneElement(
                  element,
                  {
                    key: `${keyPrefix}-row-${chunkIdx}`,
                    ...(enforceBoxWidth ? { width: effectiveWidth } : {}),
                  },
                  ...prefixNodes,
                  clonedLast
                );
              });
            }
          }

          return [
            React.cloneElement(element, {
              key: `${keyPrefix}-row`,
              ...(enforceBoxWidth ? { width: effectiveWidth } : {}),
            }),
          ];
        }
        return [React.cloneElement(element, { key: `${keyPrefix}-row` })];
      }

      if (element.props.children !== undefined) {
        return flattenToLineNodes(
          element.props.children,
          effectiveWidth,
          enforceBoxWidth,
          `${keyPrefix}-box`
        );
      }
      return [];
    }

    return [React.cloneElement(element, { key: `${keyPrefix}-el` })];
  }

  return [];
}

export const MaxSizedBox: React.FC<MaxSizedBoxProps> = ({
  maxHeight,
  maxWidth,
  overflowDirection = 'tail',
  children,
  ...props
}) => {
  const stdoutHook = typeof useStdout === 'function' ? useStdout() : undefined;
  const hasHeightCap =
    typeof maxHeight === 'number' && Number.isFinite(maxHeight) && maxHeight > 0;
  const hasWidthCap =
    typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0;

  if (!hasHeightCap && !hasWidthCap) {
    return (
      <Box flexDirection="column" {...props}>
        {children}
      </Box>
    );
  }

  const fallbackColumns =
    stdoutHook?.stdout?.columns ?? process.stdout?.columns ?? 80;
  const effectiveWidth = hasWidthCap
    ? Math.max(1, Math.floor(maxWidth!))
    : hasHeightCap
      ? Math.max(1, Math.floor(fallbackColumns))
      : undefined;

  const lineNodes = flattenToLineNodes(children, effectiveWidth, hasWidthCap);

  if (!hasHeightCap || lineNodes.length <= maxHeight!) {
    return (
      <Box flexDirection="column" {...(hasWidthCap ? { width: effectiveWidth } : {})} {...props}>
        {lineNodes}
      </Box>
    );
  }

  const effectiveMax = Math.max(1, Math.floor(maxHeight!));
  if (effectiveMax === 1) {
    return (
      <Box flexDirection="column" {...(hasWidthCap ? { width: effectiveWidth } : {})} {...props}>
        <Text color="gray" dimColor>
          {truncateVisibleWidth(`… (${lineNodes.length} lines hidden)`, effectiveWidth)}
        </Text>
      </Box>
    );
  }

  const visibleCount = effectiveMax - 1;
  const hiddenCount = lineNodes.length - visibleCount;

  if (overflowDirection === 'head') {
    const headSlice = lineNodes.slice(0, visibleCount);
    return (
      <Box flexDirection="column" {...(hasWidthCap ? { width: effectiveWidth } : {})} {...props}>
        {headSlice}
        <Text key="msb-overflow-tail" color="gray" dimColor>
          {truncateVisibleWidth(`… (${hiddenCount} lines hidden)`, effectiveWidth)}
        </Text>
      </Box>
    );
  }

  const tailSlice = lineNodes.slice(-visibleCount);
  return (
    <Box flexDirection="column" {...(hasWidthCap ? { width: effectiveWidth } : {})} {...props}>
      <Text key="msb-overflow-head" color="gray" dimColor>
        {truncateVisibleWidth(`… (${hiddenCount} lines hidden)`, effectiveWidth)}
      </Text>
      {tailSlice}
    </Box>
  );
};
