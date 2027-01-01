import { expect, it } from 'vitest';
import { explainDeclarativePermissionFromPermissions } from '../../src/security/declarative-rules.js';
import { PolicyResolver } from '../../src/security/tool-policy/policy-resolver.js';
import { DEFAULT_POLICY_CONFIG } from '../../src/security/tool-policy/types.js';

// The differential runner reads the actual decision, even on a failed assertion.
export function decision(id: string, expected: string, run: () => string | Promise<string>) {
  it(id, async ({ task }) => {
    let actual: string;
    try {
      actual = await run();
    } catch (error) {
      Object.assign(task.meta, { actual: (error as Error).name });
      throw error;
    }
    Object.assign(task.meta, { actual });
    expect(actual).toBe(expected);
  });
}

export function edit(root: string, file: string, rule: string, action: 'allow' | 'deny' = 'deny') {
  return explainDeclarativePermissionFromPermissions('Edit', { file_path: file },
    { [action]: ['Edit(' + rule + ')'] }, root).decision;
}

export function policy(file: string, value: string, action: 'allow' | 'deny', negate = false) {
  return new PolicyResolver({ ...DEFAULT_POLICY_CONFIG, globalRules: [
    { group: 'group:fs:write', action, priority: 100, conditions: [{ type: 'path', value, negate }] },
    { group: 'group:fs:write', action: action === 'allow' ? 'deny' : 'allow' },
  ] }).resolve('create_file', { args: { path: file } }).action;
}
