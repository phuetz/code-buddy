/**
 * Folder trust for test fixtures (audit of 2026-10-21, finding 1).
 *
 * A repository's `.codebuddy/` hooks, MCP servers, `permissions.allow`,
 * `trustedPlugins` and `autonomy.json` are only loaded from a trusted folder.
 * HOME is isolated per test file, so no fixture is trusted. A test whose
 * subject is a loader (not the trust decision) declares its fixtures as the
 * operator's own with the operator override `CODEBUDDY_TRUST_PROJECT=true`,
 * exactly as CI would. The trust decision itself is tested in
 * tests/security/audit-2026-10-21/n01-project-config-trust.test.ts.
 */
import { beforeEach, vi } from 'vitest';
import { PROJECT_TRUST_ENV } from '../../src/security/project-trust.js';

/** Call once at the top level of a test file: every test of the file trusts its fixtures. */
export function trustProjectFixtures(): void {
  beforeEach(() => {
    vi.stubEnv(PROJECT_TRUST_ENV, 'true');
  });
}
