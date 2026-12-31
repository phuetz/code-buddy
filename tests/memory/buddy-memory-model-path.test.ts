import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuddyMemoryClient } from '../../src/memory/buddy-memory-client.js';
import { buddyMemoryEmbedModelPath } from '../../src/memory/ckg-engine-policy.js';

const tail = path.join('.codebuddy', 'models', 'buddy-memory', 'model.onnx');

describe('buddy-memory embedding model path without HOME', () => {
  let root = '';
  afterEach(() => {
    vi.unstubAllEnvs();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses the Windows profile, then the system home, never the current directory', () => {
    expect(buddyMemoryEmbedModelPath({ USERPROFILE: '/users/a' })).toBe(path.join('/users/a', tail));
    expect(buddyMemoryEmbedModelPath({})).toBe(path.join(os.homedir(), tail));
  });

  it.skipIf(process.platform === 'win32')('hands that path to the engine it starts', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-memory-env-'));
    const seen = path.join(root, 'seen');
    const bin = path.join(root, 'buddy-memory');
    fs.writeFileSync(bin, `#!/bin/sh\nprintf %s "$BUDDY_MEMORY_EMBED_MODEL" > '${seen}'\n`, { mode: 0o755 });
    vi.stubEnv('CODEBUDDY_BUDDY_MEMORY_BIN', bin);
    vi.stubEnv('BUDDY_MEMORY_EMBED_MODEL', '');
    const client = new BuddyMemoryClient({ ledgerPath: path.join(root, 'ledger.jsonl') });
    client.available();
    await vi.waitFor(() => expect(fs.readFileSync(seen, 'utf8')).toBe(buddyMemoryEmbedModelPath()));
  });
});
