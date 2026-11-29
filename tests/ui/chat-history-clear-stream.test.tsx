import React from 'react';
import { Text, render } from 'ink';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { ChatHistory } from '../../src/ui/components/ChatHistory.js';
import type { ChatEntry } from '../../src/agent/types.js';

vi.mock('../../src/ui/context/theme-context.js', () => ({ useTheme: () => ({ colors: {}, avatars: { assistant: '', user: '' } }) }));
vi.mock('../../src/ui/utils/markdown-renderer.js', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <Text>{content}</Text> }));
vi.mock('../../src/renderers/index.js', () => ({ getRenderManager: () => ({}), isTestResultsData: () => false, isWeatherData: () => false, isCodeStructureData: () => false }));

it('renders the complete streamed answer after clearing an already committed history', async () => {
  const first: ChatEntry = { type: 'assistant', content: 'Previous answer', timestamp: new Date(1) };
  const output = Object.assign(new PassThrough(), { columns: 100, rows: 30 });
  const frames: string[] = [];
  output.on('data', (chunk) => frames.push(String(chunk)));
  const app = render(<ChatHistory entries={[first]} />, { stdout: output as unknown as NodeJS.WriteStream, stderr: output as unknown as NodeJS.WriteStream, debug: true, patchConsole: false });
  try {
    await vi.waitFor(() => expect(frames.join('\n')).toContain('Previous answer'));
    app.rerender(<ChatHistory entries={[]} />);
    await new Promise<void>(resolve => setImmediate(resolve));
    const answer: ChatEntry = { type: 'assistant', content: '1', timestamp: new Date(2), isStreaming: true };
    app.rerender(<ChatHistory entries={[answer]} />);
    await vi.waitFor(() => expect(frames.join('\n')).toContain('1'));
    const frameCount = frames.length;
    app.rerender(<ChatHistory entries={[{ ...answer, content: '1. Complete review\nFIN_D04', isStreaming: false }]} />);
    await vi.waitFor(() => expect(frames.slice(frameCount).join('\n')).toContain('FIN_D04'));
  } finally { app.unmount(); output.destroy(); }
});

it('shows eight lines and restores the complete committed tool result on demand', async () => {
  vi.stubEnv('CODEBUDDY_INK_AUDIT', '1');
  const entry: ChatEntry = { type: 'tool_result', timestamp: new Date(),
    content: Array.from({ length: 12 }, (_, i) => 'ligne-' + (i + 1)).join('\n'),
    toolResult: { success: true } };
  const short = { ...entry, content: 'sortie courte déjà imprimée' };
  const diff: ChatEntry = { ...entry, content: 'Updated fichier\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-avant\n+apres',
    toolCall: { id: 'edit', type: 'function', function: { name: 'str_replace_editor', arguments: '{}' } } };
  const tail: ChatEntry[] = Array.from({ length: 3 }, (_, i) => ({
    type: 'user', timestamp: new Date(i + 1), content: 'suite ' + i,
  }));
  const entries = [entry, short, diff, ...tail];
  const output = Object.assign(new PassThrough(), { columns: 100, rows: 40 });
  let frames = '';
  output.on('data', chunk => { frames += chunk; });
  const app = render(<ChatHistory entries={entries} />, { stdout: output as unknown as NodeJS.WriteStream, debug: false, patchConsole: false });
  try {
    await vi.waitFor(() => expect(frames).toContain('… +4 lignes (ctrl+o)'));
    expect(frames).not.toContain('ligne-9');
    expect(frames).toContain('⎿ ligne-1');
    await vi.waitFor(() => expect(frames).toContain('suite 2'));
    await new Promise(resolve => setTimeout(resolve, 50));
    frames = '';
    app.rerender(<ChatHistory entries={entries} expandedTools />);
    await vi.waitFor(() => expect(frames).toContain('ligne-12'));
    expect(frames).toContain('Détail des sorties repliées');
    expect(frames).not.toContain(short.content);
    expect(frames).not.toContain('Updated fichier');
  } finally { app.unmount(); output.destroy(); vi.unstubAllEnvs(); }
});
