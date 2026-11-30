import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDeliveryBody } from '../../src/scheduler/scheduled-delivery.js';

const fixture = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
const password = 'qa-plain-October-opaque-73!';
afterEach(() => vi.unstubAllEnvs());

describe('secret output boundary', () => {
  it('preserves the raw full contract without the exact opt-in', () => {
    for (const flag of ['', 'false', 'TRUE', 'invalid']) {
      vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', flag);
      const result = resolveDeliveryBody({ jobName: 'Job', output: fixture, status: 'ok', format: 'full' });
      expect(result).toEqual({ content: `**Cron Job: Job**\n\n${fixture}`, redactionCount: 0 });
    }
  });
  it('filters full output and sensitive title with an honest count when enabled', () => {
    vi.stubEnv('CODEBUDDY_SECRET_BOUNDARY', 'true');
    vi.stubEnv('QA_PASSWORD', password);
    const result = resolveDeliveryBody({ jobName: password, output: `sub-agent: ${fixture} ${password}`, status: 'ok', format: 'full' });
    expect(result.content).not.toContain(fixture);
    expect(result.content).not.toContain(password);
    expect(result.redactionCount).toBe(3);
  });
});
