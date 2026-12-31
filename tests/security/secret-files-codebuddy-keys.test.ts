/**
 * Code Buddy writes three private keys of its own under ~/.codebuddy, a
 * directory its file tools may read: the session encryption key
 * (`.encryption-key`), the Web Push VAPID private key (`push/vapid.json`) and
 * the fleet-rooms member secret key (`fleet/rooms-identity.json`). None of
 * them matched a secret rule (`-key` is not `.key`; `vapid`/`identity` are not
 * credential words), so view_file returned them to the model.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifySecretPath } from '../../src/security/secret-files.js';
import { TextEditorTool } from '../../src/tools/text-editor.js';

const KEY_FILES = [
  ['.codebuddy', '.encryption-key'],
  ['.codebuddy', 'push', 'vapid.json'],
  ['.codebuddy', 'fleet', 'rooms-identity.json'],
];

describe("Code Buddy's own private keys are secret files", () => {
  it.each(KEY_FILES)('classifies ~/%s/%s… as secret', (...segments: string[]) => {
    expect(classifySecretPath(path.join(os.homedir(), ...segments)).secret).toBe(true);
  });

  it.each([['.codebuddy', 'keybindings.json'], ['.codebuddy', 'trusted-keys.json']])(
    'keeps ~/%s/%s readable',
    (...segments: string[]) => {
      expect(classifySecretPath(path.join(os.homedir(), ...segments)).secret).toBe(false);
    },
  );

  describe('view_file', () => {
    const created: string[] = [];

    beforeEach(() => {
      for (const segments of KEY_FILES) {
        const file = path.join(os.homedir(), ...segments);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{"secretKey":"FAKE-KEY-MATERIAL"}');
        created.push(file);
      }
    });

    afterEach(() => {
      for (const file of created.splice(0)) fs.rmSync(file, { force: true });
    });

    it.each(KEY_FILES)('refuses to read ~/%s/%s…', async (...segments: string[]) => {
      const result = await new TextEditorTool().view(path.join(os.homedir(), ...segments));
      expect(result.success).toBe(false);
      expect(result.output ?? '').not.toContain('FAKE-KEY-MATERIAL');
    });
  });
});
