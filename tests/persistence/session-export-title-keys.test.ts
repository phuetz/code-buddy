import { describe, expect, it } from 'vitest';
import { SessionExporter, type ExportedSession } from '../../src/persistence/session-export.js';

const secret = `sk-${'a1B2c3D4'.repeat(6)}`;
const session = (args: Record<string, unknown>): ExportedSession => ({
  metadata: { id: 's', name: 'n', createdAt: 0, updatedAt: 0 },
  messages: [{ role: 'assistant', content: '', timestamp: 0, toolCalls: [{ name: 't', arguments: args }] }],
}) as unknown as ExportedSession;

describe('session export redaction', () => {
  it.each(['markdown', 'html'] as const)('screens a custom title in %s', (format) => {
    const output = new SessionExporter().export(session({}), { format, title: `key ${secret}`, includeMetadata: false });
    expect(output).not.toContain(secret);
    expect(output).toContain('[REDACTED');
  });

  // Expected names, written before the rule. In doubt, hide.
  const hidden = [
    'pass', 'dbPass', 'db_pass', 'smtp-pass', 'DB_PASS', 'ecomPass', 'telecomPass', 'intercomPass', 'rubyPass',
    'lobbyPass', 'userByPass', 'com_pass', 'by_pass', 'password', 'userPasswd', 'passphrase', 'firstPassword', 'bypassPassword',
    'passwords', 'password_new', 'db_password_old', 'passwordHash', 'userPasswords', 'passphrases',
    'auth', 'basicAuth', 'basic_auth', 'proxy-auth', 'auth_header', 'authHeader',
    'authKey', 'xAuthKey', 'authCode', 'authValue', 'authBearer', 'authString', 'authData', 'auth_code', 'auth_url', 'auth_type_secret',
  ];
  const kept = ['bypass', 'byPass', 'BYPASS', 'user_bypass', 'firstPass', 'first_pass', 'compass', 'surpass',
    'author', 'authorName', 'authority', 'passed', 'passenger', 'authentication',
    'auth_type', 'auth_mode', 'auth_method', 'auth_provider', 'auth_status', 'auth-type', 'AUTH_MODE'];
  it.each([...hidden.map((key) => [key, true]), ...kept.map((key) => [key, false])] as [string, boolean][])(
    'key %s hidden: %s', (key, hide) => {
      const output = new SessionExporter().export(session({ [key]: 'plain-value' }), { format: 'json' });
      expect(output.includes('plain-value')).toBe(!hide);
    });

  it('keeps ordinary keys ending in pass and still hides passwords', () => {
    const output = new SessionExporter().export(session({
      bypass: 'keep-bypass', firstPass: 'keep-first', dbPass: 'hide-db', pass: 'hide-pass', firstPassword: 'hide-first',
    }), { format: 'json' });
    expect(output).toContain('keep-bypass');
    expect(output).toContain('keep-first');
    expect(output).not.toMatch(/hide-/);
  });
});
