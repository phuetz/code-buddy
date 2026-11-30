import { describe, expect, it } from 'vitest';
import { ReplyLedger, enforceReplyGuard } from '../../scripts/qa/computer-use-replies.mjs';

const message = (id: string, role: string, text: string) => ({ id, role, content: [{ type: 'text', text }] });
const snapshot = (messages: unknown[], rendered: unknown[] = [], id = 'thread') => ({
  sessions: [{ id, messages }], rendered,
});

describe('permanent Cowork reply requirement', () => {
  it('freezes each episode report before later observations update the ledger', () => {
    const ledger = new ReplyLedger();
    ledger.observe(snapshot([message('u', 'user', 'bonjour'), message('a', 'assistant', 'Bonjour !')], [{ id: 'a', text: 'Bonjour !', at: 123 }]), '02');
    const first = ledger.report('02');
    ledger.observe(snapshot([message('u', 'user', 'bonjour'), message('a', 'assistant', 'Bonjour, suite !')], [{ id: 'a', text: 'Bonjour, suite !', at: 456 }]), '03');
    expect(first.messages[0].reply).toMatchObject({ text: 'Bonjour !', rendered: { at: 123 } });
  });

  it('fails a send even when the instruction and manual judgment only require sending', () => {
    const ledger = new ReplyLedger();
    ledger.observe(snapshot([]), null);
    ledger.observe(snapshot([message('u', 'user', 'bonjour')]), '02');
    const check = ledger.report('02');
    expect(check).toMatchObject({ status: 'failed', sent: 1, answered: 0 });
    expect(enforceReplyGuard({ verdict: 'S' }, check).verdict).toBe('E');
  });

  it('requires both real assistant text and a rendered receipt for that message', () => {
    const ledger = new ReplyLedger();
    const messages = [message('u', 'user', 'bonjour'), message('a', 'assistant', 'Bonjour !')];
    ledger.observe(snapshot(messages), '02');
    expect(ledger.report('02').status).toBe('failed');
    ledger.observe(snapshot(messages, [{ id: 'a', text: 'Bonjour !', at: 123 }]), '02');
    expect(ledger.report('02')).toMatchObject({ status: 'passed', sent: 1, answered: 1 });
  });

  it('does not count whitespace, tool results, an error card, or a prior answer', () => {
    for (const content of [[{ type: 'text', text: '  \n' }], [{ type: 'tool_result', content: 'OK' }], [{ type: 'error', message: '500' }]]) {
      const ledger = new ReplyLedger();
      ledger.observe(snapshot([message('old', 'assistant', 'Old reply')], [{ id: 'old', text: 'Old reply' }]), null);
      ledger.observe(snapshot([message('old', 'assistant', 'Old reply'), message('u', 'user', 'bonjour'), { id: 'a', role: 'assistant', content }], [{ id: 'a', text: 'Error / Copy' }]), '02');
      expect(ledger.report('02').answered).toBe(0);
    }
  });

  it('does not borrow a reply from another thread or reuse one for two sends', () => {
    const ledger = new ReplyLedger();
    const first = snapshot([message('u1', 'user', 'un'), message('u2', 'user', 'deux'), message('a', 'assistant', 'deux')], [{ id: 'a', text: 'deux' }]);
    ledger.observe(first, '07');
    ledger.observe(snapshot([message('else', 'assistant', 'un')], [{ id: 'else', text: 'un' }], 'other'), '07');
    expect(ledger.report('07')).toMatchObject({ status: 'failed', sent: 2, answered: 1 });
  });

  it('rejects the text error message persisted by Cowork SessionManager', () => {
    const ledger = new ReplyLedger();
    ledger.observe(snapshot([
      message('u', 'user', 'bonjour'),
      message('a', 'assistant', '**Error**: Local provider unavailable'),
    ], [{ id: 'a', text: 'Error: Local provider unavailable' }]), '02');
    expect(ledger.report('02')).toMatchObject({ status: 'failed', sent: 1, answered: 0 });
  });

  it('rejects the actual executor error bubble captured with an unavailable provider', () => {
    const ledger = new ReplyLedger();
    const text = 'Sorry, I encountered an error: CodeBuddy API error: fetch failed — Hint: network error reaching the provider.';
    ledger.observe(snapshot([
      message('u', 'user', 'bonjour'), message('a', 'assistant', text),
    ], [{ id: 'a', text }]), 'probe');
    const check = ledger.report('probe');
    expect(check).toMatchObject({ status: 'failed', sent: 1, answered: 0 });
    expect(enforceReplyGuard({ verdict: 'S' }, check).verdict).toBe('E');
  });

  it('does not count a usage footer as substantive persisted or visible reply text', () => {
    const footer = '[tokens: 2,766 in / 10 out | cost: $0.0000]';
    for (const [persisted, visible] of [
      [footer, footer],
      [`Bonjour !\n${footer}`, footer],
      [footer, 'Copy'],
      [`${footer}\n${footer}`, `${footer}\n${footer}`],
    ] as const) {
      const ledger = new ReplyLedger();
      ledger.observe(snapshot([
        message('u', 'user', 'bonjour'), message('a', 'assistant', persisted),
      ], [{ id: 'a', text: visible }]), '02');
      expect(ledger.report('02')).toMatchObject({ status: 'failed', sent: 1, answered: 0 });
    }
  });

  it('accepts substantive reply text followed by the actual Cowork usage footer', () => {
    const ledger = new ReplyLedger();
    const text = 'Bonjour !\n[tokens: 2,766 in / 10 out | cost: $0.0000]';
    ledger.observe(snapshot([
      message('u', 'user', 'bonjour'), message('a', 'assistant', text),
    ], [{ id: 'a', text }]), '02');
    expect(ledger.report('02')).toMatchObject({ status: 'passed', sent: 1, answered: 1 });
  });

  it('keeps a receipt seen before navigation, without duplicating sends on polls', () => {
    const ledger = new ReplyLedger();
    const messages = [message('u', 'user', 'bonjour'), message('a', 'assistant', 'Bonjour')];
    ledger.observe(snapshot(messages, [{ id: 'a', text: 'Bonjour' }]), '02');
    ledger.observe(snapshot(messages), '03');
    expect(ledger.report('02')).toMatchObject({ status: 'passed', sent: 1 });
    expect(ledger.report('03')).toMatchObject({ status: 'not-applicable', sent: 0 });
  });

  it('matches queued sends by their real turn IDs', () => {
    const ledger = new ReplyLedger();
    const withTurn = (id: string, role: string, turn: string) => ({ ...message(id, role, id), metadata: { turn: { id: turn } } });
    ledger.observe(snapshot([
      withTurn('u1', 'user', 't1'), withTurn('u2', 'user', 't2'),
      withTurn('a1', 'assistant', 't1'), withTurn('a2', 'assistant', 't2'),
    ], [{ id: 'a1', text: 'a1' }, { id: 'a2', text: 'a2' }]), '07');
    expect(ledger.report('07')).toMatchObject({ status: 'passed', sent: 2, answered: 2 });
  });

  it('fails closed on a missing observation instead of reporting no sends', () => {
    const ledger = new ReplyLedger();
    ledger.recordError('02', 'CDP unavailable');
    expect(ledger.report('02').status).toBe('failed');
    expect(enforceReplyGuard({ verdict: 'S' }, ledger.report('02')).verdict).toBe('E');
  });
});
