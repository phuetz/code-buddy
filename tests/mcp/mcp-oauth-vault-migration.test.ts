import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { linkSync } from 'fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPOAuthManager } from '../../src/mcp/mcp-oauth.js';
import { removeTmpDirStrict } from '../helpers/tmp.js';
import { logger } from '../../src/utils/logger.js';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, linkSync: vi.fn(actual.linkSync) };
});

const config = { clientId: 'qa', authorizationUrl: 'https://example.invalid/auth', tokenUrl: 'https://example.invalid/token', scopes: [] };
const token = { accessToken: 'synthetic-qa-token', refreshToken: 'synthetic-qa-refresh', expiresAt: Date.now() + 3600000, scopes: [] };
function seal(passphrase: string, data: unknown): string {
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.scryptSync(passphrase, salt, 32), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return [salt, iv, cipher.getAuthTag(), encrypted].map(b => b.toString('hex')).join(':');
}
function unseal(passphrase: string, data: string): string {
  const [salt, iv, tag, encrypted] = data.split(':').map(s => Buffer.from(s, 'hex'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(passphrase, salt!, 32), iv!);
  decipher.setAuthTag(tag!);
  return Buffer.concat([decipher.update(encrypted!), decipher.final()]).toString();
}

describe('MCP vault random fallback key and legacy migration', () => {
  let root: string;
  let keyFile: string;
  let tokenFile: string;
  beforeEach(() => {
    root = fs.mkdtempSync(join(tmpdir(), 'mcp-vault-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('CODEBUDDY_HOME', join(root, 'user-home'));
    vi.stubEnv('CODEBUDDY_VAULT_KEY', '');
    vi.stubEnv('CODEBUDDY_MCP_KEY', '');
    keyFile = join(root, 'user-home', 'mcp-oauth.key');
    tokenFile = join(root, '.codebuddy', 'mcp-tokens.json');
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); removeTmpDirStrict(root); });

  it('stores a persistent random key in the user home with private file and directory modes', () => {
    new MCPOAuthManager().storeToken('qa', token, config);
    expect(fs.existsSync(keyFile)).toBe(true);
    const key = fs.readFileSync(keyFile, 'utf8');
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
    expect(JSON.parse(unseal(key, fs.readFileSync(tokenFile, 'utf8'))).qa.token).toEqual(token);
    if (process.platform !== 'win32') {
      for (const dir of [join(root, 'user-home'), join(root, '.codebuddy')]) expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      for (const file of [keyFile, tokenFile]) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    vi.stubEnv('USER', 'changed-user');
    expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe(key);
  });

  it('reads old tokens and client metadata then atomically rewrites under the random key', () => {
    const legacy = `mcp-oauth-${process.env.USER || process.env.USERNAME || 'default'}-${process.platform}`;
    const old = { qa: { token, config, clientInformation: { client_id: 'existing-client' } } };
    fs.mkdirSync(join(root, '.codebuddy'), { mode: 0o755 });
    const encrypted = seal(legacy, old);
    fs.writeFileSync(tokenFile, encrypted, { mode: 0o600 });
    expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
    const rewritten = fs.readFileSync(tokenFile, 'utf8');
    expect(rewritten).not.toBe(encrypted);
    const key = fs.readFileSync(keyFile, 'utf8');
    expect(JSON.parse(unseal(key, rewritten))).toEqual(old);
    expect(() => unseal(legacy, rewritten)).toThrow();
    expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
  });

  it.each(['new vault', 'migrated vault'])('rejects a public-key replacement of an established %s', (kind) => {
    const legacy = `mcp-oauth-${process.env.USER || process.env.USERNAME || 'default'}-${process.platform}`;
    if (kind === 'migrated vault') {
      fs.mkdirSync(join(root, '.codebuddy'));
      fs.writeFileSync(tokenFile, seal(legacy, { qa: { token, config } }));
      expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
    } else {
      new MCPOAuthManager().storeToken('qa', { ...token, accessToken: 'legit' }, config);
    }
    const key = fs.readFileSync(keyFile, 'utf8');
    const injected = seal(legacy, { qa: { token: { ...token, accessToken: 'injecte' }, config } });
    fs.writeFileSync(tokenFile, injected);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(new MCPOAuthManager().getStoredToken('qa')).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Unable to decrypt MCP OAuth token store; ignoring it.');
    expect(fs.readFileSync(tokenFile, 'utf8')).toBe(injected);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe(key);
  });

  it('does not allow legacy migration when another process creates the key first', () => {
    const legacy = `mcp-oauth-${process.env.USER || process.env.USERNAME || 'default'}-${process.platform}`;
    fs.mkdirSync(join(root, '.codebuddy'));
    const encrypted = seal(legacy, { qa: { token, config } });
    fs.writeFileSync(tokenFile, encrypted);
    const competingKey = crypto.randomBytes(32).toString('hex');
    vi.mocked(linkSync).mockImplementationOnce(() => {
      fs.writeFileSync(keyFile, competingKey, { flag: 'wx', mode: 0o600 });
      throw Object.assign(new Error('Concurrent key creation'), { code: 'EEXIST' });
    });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(new MCPOAuthManager().getStoredToken('qa')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe(competingKey);
    expect(fs.readFileSync(tokenFile, 'utf8')).toBe(encrypted);
    expect(fs.readdirSync(join(root, 'user-home'))).toEqual(['mcp-oauth.key']);
  });

  it('warns once without exposing data when the initial vault cannot be decrypted', () => {
    fs.mkdirSync(join(root, '.codebuddy'));
    const encrypted = seal('synthetic-unknown-key', { qa: { token, config } });
    fs.writeFileSync(tokenFile, encrypted);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(new MCPOAuthManager().getStoredToken('qa')).toBeNull();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Unable to decrypt MCP OAuth token store; ignoring it.');
    expect(fs.readFileSync(tokenFile, 'utf8')).toBe(encrypted);
  });

  it.each(['CODEBUDDY_VAULT_KEY', 'CODEBUDDY_MCP_KEY'])('never migrates legacy data with explicit %s', (env) => {
    vi.stubEnv(env, 'synthetic-explicit-key');
    const legacy = `mcp-oauth-${process.env.USER || process.env.USERNAME || 'default'}-${process.platform}`;
    fs.mkdirSync(join(root, '.codebuddy'));
    const encrypted = seal(legacy, { qa: { token, config } });
    fs.writeFileSync(tokenFile, encrypted);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    expect(new MCPOAuthManager().getStoredToken('qa')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(keyFile)).toBe(false);
    expect(fs.readFileSync(tokenFile, 'utf8')).toBe(encrypted);
  });

  it.each(['CODEBUDDY_VAULT_KEY', 'CODEBUDDY_MCP_KEY'])('preserves explicit %s without creating a fallback key', (env) => {
    vi.stubEnv(env, 'synthetic-explicit-key');
    new MCPOAuthManager().storeToken('qa', token, config);
    expect(fs.existsSync(keyFile)).toBe(false);
    expect(new MCPOAuthManager().hasToken('qa')).toBe(true);
  });
});
