import { createCampaign, type Attempt, type Campaign } from '../../../src/daemon/campaign/schema.js';

export const source = { repository: 'code-buddy', revision: 'c1c1ddde3e875a57df78fb86ec0b82f4d88f69fb', origin: 'declared' as const };
export function fixture(): Campaign {
  return createCampaign('test-campaign', source, [{
    schemaVersion: 1, lotId: 'lot', mission: 'Prove durable transitions', sourceRevision: source,
    allowedRoots: [], prohibitions: ['no dispatch'], criteria: ['durable ACK'],
    roles: [
      { role: 'author', identity: { agent: 'a', provider: 'test', model: 'author', modelFamily: 'gpt' } },
      { role: 'reviewer', identity: { agent: 'r', provider: 'test', model: 'reviewer', modelFamily: 'claude' } },
    ], reviewPolicy: { requiredRoles: ['reviewer'] },
    budgets: { maxAttempts: 10, maxCostUsd: 10, deadlineAt: null },
  }]);
}
export function proof(role: 'author' | 'reviewer', holder: string, token: number): Attempt {
  const sha256 = 'a'.repeat(64);
  return {
    attemptId: role, parentAttemptId: null, role, sourceRevision: source,
    identity: { agent: role, provider: 'test', model: role, modelFamily: role === 'author' ? 'gpt' : 'claude' },
    lease: { holder, token }, sessionId: null, startedAt: 1, heartbeatAt: null,
    endedAt: 2, deadlineAt: 100_000, costUsd: 0, termination: 'completed', verdict: 'pass', candidateHash: sha256,
    artifacts: [{ id: `${role}-artifact`, attemptId: role, kind: role === 'author' ? 'candidate' : 'log', path: 'fixture', sha256, bytes: 0 }],
  };
}
