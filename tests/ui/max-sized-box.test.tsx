import React from 'react';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, expect, it } from 'vitest';
import { Text, render } from 'ink';
import { MaxSizedBox } from '../../src/ui/shared/max-sized-box.js';
import { ChatHistory } from '../../src/ui/components/ChatHistory.js';
import { ThemeProvider } from '../../src/ui/context/theme-context.js';
import type { ChatEntry } from '../../src/agent/codebuddy-agent.js';

// Strip ANSI escape codes (including private mode sequences like ?25l/?25h)
function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, '');
}

function renderWithInk(
  element: React.ReactElement,
  options: { columns?: number; rows?: number } = {}
): {
  lastFrame: () => string;
  allOutput: () => string;
  rerender: (nextElement: React.ReactElement) => void;
  unmount: () => void;
} {
  const frames: string[] = [];
  const stdout = new EventEmitter() as EventEmitter & {
    columns: number;
    rows: number;
    isTTY: boolean;
    write: (chunk: string | Uint8Array) => boolean;
  };
  stdout.columns = options.columns ?? 80;
  stdout.rows = options.rows ?? 24;
  stdout.isTTY = true;
  stdout.write = (chunk: string | Uint8Array) => {
    const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    const cleaned = stripAnsi(str);
    if (cleaned.length > 0) {
      frames.push(cleaned);
    }
    return true;
  };

  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  const instance = render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });

  return {
    lastFrame: () => frames[frames.length - 1] ?? '',
    allOutput: () => frames.join('\n'),
    rerender: (nextElement: React.ReactElement) => instance.rerender(nextElement),
    unmount: () => instance.unmount(),
  };
}

describe('MaxSizedBox and ChatHistory streaming height cap (real Ink render)', () => {
  it('caps vertical output to maxHeight lines and shows hidden line count on overflow', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`);
    const { lastFrame, unmount } = renderWithInk(
      <MaxSizedBox maxHeight={6}>
        {lines.map((line, idx) => (
          <Text key={idx}>{line}</Text>
        ))}
      </MaxSizedBox>
    );

    const output = lastFrame().trimEnd();
    unmount();
    const renderedLines = output.split('\n');

    expect(renderedLines.length).toBeLessThanOrEqual(6);
    expect(output).toContain('15 lines hidden');
    expect(output).not.toContain('Line 1\n');
    expect(output).toContain('Line 20');
  });

  it('splits multiline Text children and caps total rendered lines to maxHeight', () => {
    const multilineBlock = Array.from({ length: 18 }, (_, i) => `Chunk line ${i + 1}`).join('\n');
    const { lastFrame, unmount } = renderWithInk(
      <MaxSizedBox maxHeight={5}>
        <Text>{multilineBlock}</Text>
      </MaxSizedBox>
    );

    const output = lastFrame().trimEnd();
    unmount();
    const renderedLines = output.split('\n');

    expect(renderedLines.length).toBeLessThanOrEqual(5);
    expect(output).toContain('14 lines hidden');
    expect(output).toContain('Chunk line 18');
  });

  it('wraps lines exceeding maxWidth and caps total visual lines to maxHeight', () => {
    const { lastFrame, unmount } = renderWithInk(
      <MaxSizedBox maxHeight={4} maxWidth={12}>
        <Text>0123456789ABCDEFGHIJ</Text>
        <Text>KLMNOPQRSTUVWXYZ0123</Text>
        <Text>456789abcdefghijklmno</Text>
      </MaxSizedBox>
    );

    const output = lastFrame().trimEnd();
    unmount();
    const renderedLines = output.split('\n');

    expect(renderedLines.length).toBeLessThanOrEqual(4);
    for (const line of renderedLines) {
      expect(line.length).toBeLessThanOrEqual(12);
    }
    expect(output).toContain('…');
  });

  it('caps in-flight streaming entry height in ChatHistory to rows - 1 without truncating Static finalized entries', () => {
    const originalRows = process.stdout.rows;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, 'rows', {
      value: 10,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdout, 'columns', {
      value: 80,
      configurable: true,
      writable: true,
    });

    try {
      const staticText = Array.from({ length: 12 }, (_, i) => `StaticDone_${i + 1}`).join('\n');
      const streamingText = Array.from({ length: 30 }, (_, i) => `StreamLive_${i + 1}`).join('\n');

      const entries: ChatEntry[] = [
        {
          type: 'user',
          content: staticText,
          timestamp: new Date(1000),
          isStreaming: false,
        },
        {
          type: 'assistant',
          content: streamingText,
          timestamp: new Date(2000),
          isStreaming: true,
        },
      ];

      const { lastFrame, allOutput, unmount } = renderWithInk(
        <ThemeProvider>
          <ChatHistory entries={entries} />
        </ThemeProvider>,
        {
          columns: 80,
          rows: 10,
        }
      );
      const output = allOutput();
      const frame = lastFrame().trimEnd();
      unmount();

      // Finalized entry must still have both start and end lines
      expect(output).toContain('StaticDone_1');
      expect(output).toContain('StaticDone_12');

      // In-flight streaming entry (30 lines) exceeds rows - 1 (9 lines) so it must be height-capped
      expect(output).toContain('lines hidden');
      expect(output).not.toContain('StreamLive_1\n');
      expect(output).toContain('StreamLive_30');

      const frameLines = frame.split('\n');
      const assistantHeaderIdx = frameLines.findIndex((l) => l.includes('Code Buddy'));
      expect(assistantHeaderIdx).toBeGreaterThanOrEqual(0);
      const assistantLines = frameLines.slice(assistantHeaderIdx);
      expect(assistantLines.length).toBeLessThanOrEqual(9);
    } finally {
      Object.defineProperty(process.stdout, 'rows', {
        value: originalRows,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(process.stdout, 'columns', {
        value: originalColumns,
        configurable: true,
        writable: true,
      });
    }
  });

  it('caps visual height of in-flight streaming entry in ChatHistory to rows - 1 when long lines wrap in a 12x80 terminal', () => {
    const originalRows = process.stdout.rows;
    const originalColumns = process.stdout.columns;
    Object.defineProperty(process.stdout, 'rows', {
      value: 12,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdout, 'columns', {
      value: 80,
      configurable: true,
      writable: true,
    });

    try {
      // 8 lines of ~162 chars each: only 8 '\n' lines (< 11), but 24 visual lines after wrapping at 80 columns
      const longLines = Array.from(
        { length: 8 },
        (_, i) => `L${i + 1}${' mot'.repeat(40)}`
      ).join('\n');

      const entries: ChatEntry[] = [
        {
          type: 'user',
          content: 'bonjour',
          timestamp: new Date(1000),
          isStreaming: false,
        },
        {
          type: 'assistant',
          content: longLines,
          timestamp: new Date(2000),
          isStreaming: true,
        },
      ];

      const { lastFrame, unmount } = renderWithInk(
        <ThemeProvider>
          <ChatHistory entries={entries} />
        </ThemeProvider>,
        {
          columns: 80,
          rows: 12,
        }
      );
      const frame = lastFrame().trimEnd();
      unmount();

      const frameLines = frame.split('\n');
      const assistantHeaderIdx = frameLines.findIndex((l) => l.includes('Code Buddy'));
      expect(assistantHeaderIdx).toBeGreaterThanOrEqual(0);
      const assistantLines = frameLines.slice(assistantHeaderIdx);

      // Visual height of streaming assistant block must be <= rows - 1 (11 lines)
      expect(assistantLines.length).toBeLessThanOrEqual(11);
      // Total frame (4 lines Static 'You / bonjour' + 11 lines assistant) must be <= 15 lines
      expect(frameLines.length).toBeLessThanOrEqual(15);
      // Every rendered line must fit within the 80-column terminal width
      for (const line of frameLines) {
        expect(line.length).toBeLessThanOrEqual(80);
      }
      // Wrapped overflow must show hidden lines indicator, hide L1, and keep L8
      expect(frame).toContain('lines hidden');
      expect(frame).not.toContain('L1 mot');
      expect(frame).toContain('L8');

      // Also verify assistant with toolCalls (plain-text MaxSizedBox branch) and ReasoningBlock with wrapped lines
      const toolCallsEntries: ChatEntry[] = [
        {
          type: 'assistant',
          content: longLines,
          timestamp: new Date(3000),
          isStreaming: true,
          toolCalls: [{ id: 'tc1', type: 'function', function: { name: 'bash', arguments: '{}' } }],
        },
      ];
      const tcRender = renderWithInk(
        <ThemeProvider>
          <ChatHistory entries={toolCallsEntries} />
        </ThemeProvider>,
        { columns: 80, rows: 12 }
      );
      const tcFrame = tcRender.lastFrame().trim();
      tcRender.unmount();
      const tcLines = tcFrame.split('\n');
      expect(tcLines.length).toBeLessThanOrEqual(11);
      expect(tcFrame).toContain('lines hidden');

      const reasoningEntries: ChatEntry[] = [
        {
          type: 'reasoning',
          content: longLines,
          timestamp: new Date(4000),
          isStreaming: true,
        },
      ];
      const rRender = renderWithInk(
        <ThemeProvider>
          <ChatHistory entries={reasoningEntries} />
        </ThemeProvider>,
        { columns: 80, rows: 12 }
      );
      const rFrame = rRender.lastFrame().trim();
      rRender.unmount();
      expect(rFrame.split('\n').length).toBeLessThanOrEqual(11);
      expect(rFrame).toContain('lines hidden');

      // Small terminal (< 5 rows, e.g. rows=3 -> rows - 1 = 2) must not exceed 2 lines for streaming assistant block
      const smallRender = renderWithInk(
        <ThemeProvider>
          <ChatHistory entries={[entries[1]!]} />
        </ThemeProvider>,
        { columns: 80, rows: 3 }
      );
      const smallFrame = smallRender.lastFrame().trim();
      smallRender.unmount();
      expect(smallFrame.split('\n').length).toBeLessThanOrEqual(2);
    } finally {
      Object.defineProperty(process.stdout, 'rows', {
        value: originalRows,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(process.stdout, 'columns', {
        value: originalColumns,
        configurable: true,
        writable: true,
      });
    }
  });
});
