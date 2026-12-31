// @vitest-environment happy-dom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MessageCard } from '../src/renderer/components/MessageCard';
import { assistantDisplayText } from '../src/renderer/utils/assistant-text';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

it('renders the persisted assistant reply reported by Patrice through the real Markdown pipeline', async () => {
  const reply = 'Bonjour toi. Je suis là, on peut simplement discuter. Comment tu vas aujourd’hui ?';
  const { container } = render(<MessageCard message={{
    id: 'persisted-reply', sessionId: 'discussion', role: 'assistant', timestamp: 0,
    content: [{ type: 'text', text: `${reply}\n[tokens: 7,567 in / 21 out | cost: $0.0000]` }],
  }} />);
  await waitFor(() => {
    expect(container.querySelector('.prose-chat p')?.textContent).toContain(reply);
  });
  expect(container.textContent).not.toContain('[tokens:');
});

it.each(['\n', ' '])('hides legacy accounting with separator %j', (separator) => {
  expect(assistantDisplayText(`Bonjour.${separator}[tokens: 7,567 in / 21 out | cost: $0.0000]`)).toBe('Bonjour.');
});

it.each([
  'Le coût est de $2.50.',
  'Exemple : `[tokens: 1 in / 2 out | cost: $0.0000]`',
  '```text\n[tokens: 1 in / 2 out | cost: $0.0000]\n```',
  '[tokens: 1 in / 2 out | cost: $0.0000]\nVoici une explication.',
])('preserves ordinary prose and accounting examples: %s', (text) => {
  expect(assistantDisplayText(text)).toBe(text);
});

it('preserves a user message and the original persisted content', () => {
  const text = '[tokens: 1 in / 2 out | cost: $0.0000]';
  const message = { id: 'user', sessionId: 'discussion', role: 'user' as const, timestamp: 0,
    content: [{ type: 'text' as const, text }] };
  const { container } = render(<MessageCard message={message} />);
  expect(container.textContent).toContain(text);
  expect(message.content[0].text).toBe(text);
});
