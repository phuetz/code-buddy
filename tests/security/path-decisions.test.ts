import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, vi } from 'vitest';
import { protectedUserDataPaths, userDataToolRefusal, withUserDataScope } from '../../src/security/user-data-scope.js';
import { ExecPolicy } from '../../src/sandbox/execpolicy.js';
import { buildToolApprovalKey } from '../../src/security/tool-policy/approval-scope.js';
import { evaluateShellExecution } from '../../src/tools/bash/execution-policy.js';
import { workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';
import { isConfinedTarget } from '../../src/agent/workspace-confine.js';
import { pathBoundaryOf } from '../../src/security/permission-modes.js';
import { decision, edit, policy } from './path-decision-cases.js';

const host = process.platform;
let base: string, root: string, link: string;
const platform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value });
const compare = (a: string, b: string) => a === b ? 'equal' : 'distinct';
const key = (cwd: string) => buildToolApprovalKey('edit', { path: '../a' }, cwd);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.homedir(), 'paths-'));
  root = path.join(base, 'real', 'project');
  link = path.join(base, 'project');
  fs.mkdirSync(path.join(root, 'src', 'gen'), { recursive: true });
});
afterEach(() => {
  platform(host);
  vi.restoreAllMocks();
});

describe('linked project', () => {
  beforeEach(() => {
    fs.symlinkSync(root, link, 'junction');
    fs.symlinkSync(base, path.join(root, 'src', 'out'), 'junction');
    vi.spyOn(process, 'cwd').mockReturnValue(link);
  });
  decision('R1a', 'allow', () => edit(link, 'src/a', 'src/**', 'allow'));
  decision('R1b', 'deny', () => edit(link, 'src/a', 'src/**'));
  decision('R1c', 'ask', () => edit(link, 'src/gen/a', 'src/**,!src/gen/**'));
  decision('R1d', 'allow', () => policy('src/a', 'src/*', 'allow'));
  decision('R1e', 'deny', () => policy('src/a', 'src/*', 'deny'));
  decision('R1f', 'allow', () => policy('src/a', 'src/*', 'deny', true));
  decision('R1g', 'ask', () => edit(link, 'src/out/a', 'src/**', 'allow'));
  decision('R1h', 'ask', () => edit(link, 'src/out/a', 'src/out/**', 'allow'));
  decision('R1i', 'deny', () => edit(link, 'src/out/a', 'src/**,!src/out/**'));
  decision('R1j', 'deny', () => policy('src/out/a', 'src/out/*', 'allow'));
  decision('R1k', 'deny', () => policy('src/out/a', 'src/out/*', 'deny', true));
  decision('R1l', 'ask', () => edit(link, 'src/gen/a', 'src/**,!src/gen/**', 'allow'));
  decision('R1m', 'deny', () => policy('src/a', 'src/*', 'allow', true));
  decision('R6d', 'distinct', () => compare(key(link), key(root)));
  decision('R6e', 'distinct', () => {
    const first = key(link);
    fs.renameSync(link, link + '-old');
    fs.symlinkSync(base, link, 'junction');
    return compare(first, key(link));
  });
});

describe.skipIf(host === 'win32')('literal POSIX names', () => {
  beforeEach(() => { vi.spyOn(process, 'cwd').mockReturnValue(root); });
  decision('R4a', 'deny', () => policy('sandbox\\a', 'sandbox/*', 'allow'));
  decision('R4b', 'deny', () => policy('sandbox\\a', 'sandbox/*', 'deny', true));
  decision('R4c', 'ask', () => edit(root, 'sandbox\\a', 'sandbox/**', 'allow'));
  decision('R4d', 'deny', () => edit(root, 'sandbox\\a', 'sandbox/**'));
  decision('R4e', 'ask', () => edit(root, 'sandbox\\a', '**,!sandbox/**', 'allow'));
  decision('RM2a', 'ask', () => edit(root, 'foo/bar', 'foo\\bar', 'allow'));
  decision('RM2b', 'allow', () => edit(root, 'foo\\bar', 'foo\\bar', 'allow'));
});

for (const [name, t, d] of [['c++', 'a', 'b'], ['app (x86)', 'c', 'd'], ['[test]', 'e', 'f'], ['[', 'g', 'h']] as const) {
  describe(name, () => {
    beforeEach(() => {
      root = path.join(base, name);
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      vi.spyOn(process, 'cwd').mockReturnValue(root);
    });
    decision('R5' + t, 'allow', () => name === '[' ? policy('src/a', 'other/*', 'deny') : policy('src/a', 'src/*', 'allow'));
    decision('R5' + d, name === '[' ? 'ask' : 'allow', () =>
      name === '[' ? edit(root, 'src/a', 'other/**') : edit(root, 'src/a', 'src/**', 'allow'));
  });
}

describe('volume case sensitivity', () => {
  let other: string;
  beforeEach(({ skip }) => {
    other = path.join(base, 'real', 'PROJECT');
    if (fs.existsSync(other)) skip();
    fs.mkdirSync(other);
    if (host === 'linux') platform('darwin');
  });
  decision('VL-mcp', 'deny', () => isConfinedTarget(root, path.join(other, 'new')) ? 'allow' : 'deny');
  decision('VL-mode', 'deny', () => pathBoundaryOf([other], root) === 'outside' ? 'deny' : 'allow');
  decision('VL-read', 'deny', () => workspaceFileRefusal(other, 'read', root) ? 'deny' : 'allow');
  decision('VL-edit', 'ask', () => {
    fs.mkdirSync(path.join(root, 'SRC'));
    return edit(root, 'SRC/new', 'src/**', 'allow');
  });
  decision('R6a', 'distinct', () => compare(key(root), key(other)));
  decision('R6b', 'distinct', () => {
    const shell = new ExecPolicy();
    return compare(shell.evaluateShellCommand('echo ok', root).approvalKey, shell.evaluateShellCommand('echo ok', other).approvalKey);
  });
  decision('R6c', 'distinct', async () => compare((await evaluateShellExecution('echo ok', root)).approvalKey,
    (await evaluateShellExecution('echo ok', other)).approvalKey));
});

decision('RM1', 'fresh', () => {
  fs.symlinkSync(root, link, 'junction');
  return withUserDataScope({ root, paths: [link] }, () => {
    const stat = vi.spyOn(fs, 'lstatSync');
    if (!userDataToolRefusal('other') || stat.mock.calls.length) return 'unnecessary lookup';
    if (!protectedUserDataPaths().includes(fs.realpathSync.native(root))) return 'unexpanded';
    fs.renameSync(link, link + '-old');
    fs.symlinkSync(base, link, 'junction');
    return protectedUserDataPaths().includes(fs.realpathSync.native(base)) ? 'fresh' : 'stale';
  });
});

// A shared ancestor outside the opened project is not a trusted boundary.
describe('linked monorepo', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(base, 'real', 'shared'));
    fs.symlinkSync(path.join(base, 'real'), path.join(base, 'mono'), 'junction');
    link = path.join(base, 'mono', 'project');
    vi.spyOn(process, 'cwd').mockReturnValue(link);
  });
  decision('VM1-edit', 'ask', () => edit(link, '../shared/a', '../shared/**', 'allow'));
  decision('VM1-policy', 'deny', () => policy('../shared/a', '../shared/*', 'allow'));
});
