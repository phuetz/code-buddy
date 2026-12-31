import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PolicyManager } from '../../src/security/tool-policy/policy-manager.js';

describe('a conditional rule is evaluated on every call', () => {
  let root = '';
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-cache-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('does not reuse the answer given for other arguments', () => {
    const manager = new PolicyManager(root);
    manager.addGlobalRule({
      group: 'group:fs', action: 'deny', reason: 'under test',
      conditions: [{ type: 'pattern', value: 'blocked' }],
    });
    expect(manager.checkTool('view_file', { url: 'fine' }).reason).not.toBe('under test');
    expect(manager.checkTool('view_file', { url: 'blocked' })).toMatchObject({ action: 'deny', reason: 'under test' });
  });
});
