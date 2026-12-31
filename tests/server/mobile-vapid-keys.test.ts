import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import webpush from 'web-push';
import { afterEach, describe, expect, it } from 'vitest';
import { loadOrCreateVapidKeys, resolvePushDir } from '../../src/server/mobile/push.js';

describe('VAPID keys', () => {
  let home: string | undefined;
  const env = () => ({ CODEBUDDY_HOME: home, HOME: home, CODEBUDDY_MOBILE_PUSH: 'true' }) as NodeJS.ProcessEnv;
  afterEach(() => { if (home) fs.rmSync(home, { recursive: true, force: true }); });
  const bytes = (key: string) => Buffer.from(key, 'base64url').length;

  it('are accepted by web-push and by the browser format', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'vapid-'));
    const keys = loadOrCreateVapidKeys(env())!;
    expect([bytes(keys.publicKey), bytes(keys.privateKey)]).toEqual([65, 32]);
    expect(() => webpush.setVapidDetails('mailto:mobile@localhost', keys.publicKey, keys.privateKey)).not.toThrow();
    expect(loadOrCreateVapidKeys(env())).toEqual(keys);
  });

  it('replace a stored pair in the unusable DER form', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'vapid-'));
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    fs.mkdirSync(resolvePushDir(env()), { recursive: true });
    fs.writeFileSync(path.join(resolvePushDir(env()), 'vapid.json'), JSON.stringify({
      publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    }));
    expect(bytes(loadOrCreateVapidKeys(env())!.publicKey)).toBe(65);
  });
});
