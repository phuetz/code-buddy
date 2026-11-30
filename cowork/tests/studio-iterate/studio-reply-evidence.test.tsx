// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioChatPanel } from '../../src/renderer/components/studio-iterate/StudioChatPanel';
import { sessionToStudioMessages } from '../../src/renderer/components/studio/studio-chat-adapter';
import { ReplyLedger, installReplyObserver, readReplySnapshot } from '../../../scripts/qa/computer-use-replies.mjs';

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent ?? ''; } });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100, toJSON: () => ({}) });
  Object.defineProperty(Element.prototype, 'checkVisibility', { configurable: true, value: () => true });
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  (window as unknown as { __computerUseReplies?: { observer: MutationObserver } }).__computerUseReplies?.observer.disconnect();
  cleanup();
  vi.restoreAllMocks();
});

const text = (value: string) => ({ type: 'text', text: value });
const user = { id: 'user', role: 'user', content: [text('Construis une app')] };

async function observe(messages: unknown[]) {
  Object.assign(window, { electronAPI: { invoke: async (request: { type: string }) => request.type === 'session.list' ? [{ id: 'thread' }] : messages } });
  installReplyObserver();
  const ledger = new ReplyLedger();
  ledger.observe(await readReplySnapshot(), '07');
  return ledger.report('07');
}

describe('Studio reply evidence from the rendered application', () => {
  it('keeps the first visible receipt time across passive polls', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const assistant = { id: 'answer', role: 'assistant', content: [text('Bonjour !')] };
    render(<StudioChatPanel messages={sessionToStudioMessages([user, assistant])} />);
    await observe([user, assistant]);
    clock.mockReturnValue(2000);
    const later = await readReplySnapshot();
    expect(later.rendered.find((receipt: { id: string }) => receipt.id === 'answer').at).toBe(1000);
  });

  it('links a plan-stripped, multi-block reply to its persisted identity', async () => {
    const assistant = { id: 'answer', role: 'assistant', content: [
      text('```plan\n{"title":"Tasks","steps":[]}\n```\n'),
      { type: 'tool_result', content: 'index.html written' },
      text('**App créée.**\n'), text('Ouvrir index.html.'),
    ] };
    render(<StudioChatPanel messages={sessionToStudioMessages([user, assistant])} />);
    expect(await observe([user, assistant])).toMatchObject({ status: 'passed', sent: 1, answered: 1 });
  });

  it('does not borrow an old visible reply with the same text', async () => {
    const old = { id: 'old-answer', role: 'assistant', content: [text('Bonjour !')] };
    const current = { id: 'new-answer', role: 'assistant', content: [text('Bonjour !')] };
    render(<StudioChatPanel messages={sessionToStudioMessages([old])} />);
    expect(await observe([old, user, current])).toMatchObject({ status: 'failed', sent: 1, answered: 0 });
  });
});
