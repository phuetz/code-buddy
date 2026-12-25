import { describe, expect, it } from 'vitest';
import {
  APPROVAL_SCOPE,
  hasApprovalAuthority,
  isOwnerDevicePrincipal,
} from '../../src/server/auth/approval-scope.js';

describe('approval scope', () => {
  it('exports the approvals scope and keeps it off the owner-device exception', () => {
    expect(APPROVAL_SCOPE).toBe('approvals');
    expect(isOwnerDevicePrincipal('agent', 'owner')).toBe(true);
    expect(isOwnerDevicePrincipal('agent', undefined)).toBe(false);
    expect(hasApprovalAuthority({ scopes: ['chat', 'tools', APPROVAL_SCOPE] })).toBe(true);
    expect(hasApprovalAuthority({ scopes: ['chat', 'tools', 'fleet:listen', 'peer:invoke'] })).toBe(false);
    expect(hasApprovalAuthority({
      scopes: ['chat', 'chat:stream', 'sessions', 'tools'],
      profile: 'agent',
      identity: 'owner',
    })).toBe(true);
    expect(hasApprovalAuthority({ scopes: [APPROVAL_SCOPE] })).toBe(false);
  });
});
