import { describe, expect, it } from 'vitest';
import { isPeerScopeAllowed, assertPeerToolInvokeAllowed } from '../../src/fleet/permissions.js';

describe('peer scope omission fails closed', () => {
  it('refuses absent and empty scopes while preserving explicit permissions', () => {
    expect(isPeerScopeAllowed('view_file')).toBe(false);
    expect(() => assertPeerToolInvokeAllowed({ toolName: 'view_file', fleetSafe: true })).toThrow('PEER_SCOPE_DENIED');
    expect(isPeerScopeAllowed('view_file', [])).toBe(false);
    expect(isPeerScopeAllowed('view_file', ['peer:invoke'])).toBe(true);
    expect(isPeerScopeAllowed('view_file', ['*'])).toBe(true);
  });
});
