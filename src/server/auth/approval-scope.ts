/**
 * Scope that may answer a confirmation. It is not part of the default fleet
 * token. The native owner device (profile agent, identity owner) stays an
 * approval surface without this scope, so its JWT claims stay unchanged.
 */
export const APPROVAL_SCOPE = 'approvals' as const;

export function isOwnerDevicePrincipal(
  profile: string | undefined,
  identity: string | undefined,
): boolean {
  return profile === 'agent' && identity === 'owner';
}

/** Tools plus either the approvals scope or the owner-device exception. */
export function hasApprovalAuthority(input: {
  scopes: readonly string[];
  profile?: string;
  identity?: string;
}): boolean {
  if (!input.scopes.includes('tools')) return false;
  return input.scopes.includes(APPROVAL_SCOPE)
    || isOwnerDevicePrincipal(input.profile, input.identity);
}
