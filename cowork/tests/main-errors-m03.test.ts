import { describe, expect, it } from 'vitest';
import { toUserFacingErrorText } from '../src/main/claude/agent-runner-message-end';

describe('M03 normalized main-process diagnostics', () => {
  it.each([
    ['first_response_timeout', 'RESPONSE_TIMEOUT'], ['empty_success_result', 'EMPTY_RESPONSE'],
    ['HTTP 400 bad request', 'INVALID_REQUEST'], ['401 Unauthorized', 'AUTH_ERROR'],
    ['429 rate limit', 'RATE_LIMIT'], ['503 overloaded', 'UPSTREAM_ERROR'],
    ['fetch failed: ECONNRESET', 'NETWORK_ERROR'],
  ])('normalizes %s', (raw, code) => {
    const message = toUserFacingErrorText(raw);
    expect(message).toContain(`[${code}]`);
    expect(message).not.toMatch(/[\u3400-\u9fff]/);
    if (!raw.includes('_')) expect(message).toContain(raw);
  });
});
