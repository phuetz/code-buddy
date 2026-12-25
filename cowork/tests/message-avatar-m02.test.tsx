// @vitest-environment jsdom
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MessageCard } from '../src/renderer/components/MessageCard';

vi.mock('../src/renderer/components/message/ContentBlockView', () => ({ ContentBlockView: () => null }));
afterEach(cleanup);
it('renders the assistant avatar using a public asset shipped by Vite', () => {
  const { container } = render(<MessageCard message={{ id: 'qa-avatar', sessionId: 'qa', role: 'assistant', timestamp: 0, content: [] }} />);
  const image = container.querySelector('img');
  expect(image).not.toBeNull();
  const src = image!.getAttribute('src')!;
  expect(src).not.toBe('icon.png');
  expect(fs.existsSync(path.resolve('public', src.replace(/^\.\//, '')))).toBe(true);
});
