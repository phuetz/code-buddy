// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MessageCard } from '../src/renderer/components/MessageCard';
import type { ContentBlock } from '../src/renderer/types';

vi.mock('../src/renderer/components/message/ContentBlockView', () => ({
  ContentBlockView: ({ block }: { block: ContentBlock }) => block.type === 'text' ? <p>{block.text}</p> : <span>Activity</span>,
}));
afterEach(cleanup);

describe('completed assistant bubble without visible content', () => {
  it.each<{ content: ContentBlock[] }>([
    { content: [] }, { content: [{ type: 'text', text: '' }] }, { content: [{ type: 'text', text: ' \n' }] },
  ])(
    'shows a readable fallback for stored empty content (%j)', ({ content }) => {
      render(<MessageCard message={{ id: 'empty', sessionId: 'qa', role: 'assistant', timestamp: 1, content }} />);
      expect(screen.getByRole('alert').textContent).toContain('empty response');
    },
  );

  it('does not report an empty response while streaming', () => {
    render(<MessageCard isStreaming message={{ id: 'live', sessionId: 'qa', role: 'assistant', timestamp: 1, content: [] }} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not report a normal response as empty', () => {
    render(<MessageCard message={{ id: 'ok', sessionId: 'qa', role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'Bonjour' }] }} />);
    expect(screen.getByText('Bonjour')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
