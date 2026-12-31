import { describe, expect, it } from 'vitest';
import { parseElicitationDecision } from '../../src/server/mcp/approval-elicitation.js';

describe('an MCP elicitation form is not an approval by itself', () => {
  it.each([
    ['declined in the form', { action: 'accept', content: { decision: 'decline' } }],
    ['denied through confirmed', { action: 'accept', content: { confirmed: false } }],
    ['contradicting itself', { action: 'accept', content: { decision: 'accept', confirmed: false } }],
    ['unknown decision', { action: 'accept', content: { decision: 'maybe' } }],
    ['decision of another type', { action: 'accept', content: { decision: true } }],
    ['unknown content', { action: 'accept', content: { note: 'no thanks' } }],
    ['empty content', { action: 'accept', content: {} }],
    ['no content at all', { action: 'accept' }],
    ['top level contradiction', { action: 'accept', decision: 'denied', content: { decision: 'accept' } }],
    ['unknown action with an approval', { action: 'later', decision: 'approved' }],
    ['refused action with an approval', { action: 'decline', content: { decision: 'accept' } }],
    ['two top level answers that disagree', { decision: 'approved', confirmed: false }],
    ['content that disagrees', { confirmed: true, content: { decision: 'decline' } }],
  ])('refuses: %s', (_name, response) => {
    expect(parseElicitationDecision(response).approved).toBe(false);
  });

  it.each([
    { action: 'accept', content: { decision: 'accept' } },
    { action: 'accept', content: { confirmed: true } },
    { decision: 'approved' },
    { decision: { type: 'approved' } },
    { confirmed: true },
    { content: { decision: 'accept' } },
  ])('still approves %o', response => {
    expect(parseElicitationDecision(response)).toEqual({ approved: true });
  });
});
