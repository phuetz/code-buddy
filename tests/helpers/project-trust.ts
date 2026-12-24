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
import { afterEach, beforeEach } from 'vitest';
import { PROJECT_TRUST_ENV } from '../../src/security/project-trust.js';

/** Every test of the enclosing `describe` (or of the file) trusts its fixtures, and only those. */
export function trustProjectFixtures(): void {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env[PROJECT_TRUST_ENV];
    process.env[PROJECT_TRUST_ENV] = 'true';
  });
  afterEach(() => {
    if (previous === undefined) delete process.env[PROJECT_TRUST_ENV];
    else process.env[PROJECT_TRUST_ENV] = previous;
  });
}
