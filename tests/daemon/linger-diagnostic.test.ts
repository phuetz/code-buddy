import { describe, expect, it } from 'vitest';
import { diagnoseLinger } from '../../src/daemon/linger-diagnostic.js';

describe('diagnoseLinger', () => {
  it('gives an explicit administrative instruction even if loginctl is unavailable', async () => {
    const result = await diagnoseLinger(99999999);
    expect(['enabled', 'disabled', 'unknown']).toContain(result.status);
    expect(result.instruction).toContain('loginctl enable-linger 99999999');
  });
});
