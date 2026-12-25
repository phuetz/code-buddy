import { describe, expect, it } from 'vitest';
import { DataRedactionEngine } from '../../src/security/data-redaction.js';

describe('PEM redaction after compilation', () => {
  it.each(['RSA ', 'EC ', '', 'ENCRYPTED ', 'OPENSSH '])('redacts %sprivate keys with their full boundaries', (kind) => {
    const boundary = '-'.repeat(5);
    const label = `${kind}PRIVATE KEY`;
    const fixture = `${boundary}BEGIN ${label}${boundary}\nsynthetic fixture\n${boundary}END ${label}${boundary}`;
    const engine = new DataRedactionEngine();
    try {
      const result = engine.redact(`before\n${fixture}\nafter`);
      expect(result.redacted).toMatch(/^before\n\[REDACTED:[A-Z_]+\]\nafter$/);
      expect(result.redactions).toContainEqual(expect.objectContaining({ category: 'private_key', severity: 'critical' }));
      expect(result.redacted).not.toContain('synthetic fixture');
    } finally {
      engine.dispose();
    }
  });
});
