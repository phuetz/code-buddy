import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as secrets from '../../src/security/secret-files.js';
import { instructionFileRefusal } from '../../src/context/instruction-file-guard.js';
import { createContextRegistry, resolveJitContext, resolveProjectContext } from '../../src/context/project-context.js';
import { logger } from '../../src/utils/logger.js';
import { canonicalPath } from '../setup/platform-fixtures.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

trustProjectFixtures();
afterEach(() => { vi.restoreAllMocks(); });

it.each([true, false])('classifies an identical spelling only once per decision (native available = %s)', available => {
  if (!available) vi.spyOn(realpathSync, 'native').mockImplementation(() => { throw new Error('native unavailable'); });
  const root = canonicalPath(mkdtempSync(join(homedir(), 'instructions-')));
  const file = join(root, 'guide.md');
  writeFileSync(file, 'Guide');
  const classify = vi.spyOn(secrets, 'classifySecretPath');
  expect(instructionFileRefusal(file, root, false)).toBeNull();
  expect(classify).toHaveBeenCalledTimes(1);
  expect(instructionFileRefusal(file, root, false)).toBeNull();
  expect(classify).toHaveBeenCalledTimes(2);
});

it('skips an already injected file but checks a new local variant', () => {
  const root = canonicalPath(mkdtempSync(join(homedir(), 'instructions-')));
  const opts = { projectRoot: root, registry: createContextRegistry(), fileNames: ['AGENTS.md'] };
  const accessed = join(root, 'file.ts');
  writeFileSync(join(root, 'AGENTS.md'), 'Base');
  expect(resolveJitContext(accessed, opts).text).toContain('Base');
  const classify = vi.spyOn(secrets, 'classifySecretPath');
  expect(resolveJitContext(accessed, opts).text).toBe('');
  expect(classify).not.toHaveBeenCalled();
  writeFileSync(join(root, 'AGENTS.local.md'), 'Local');
  expect(resolveJitContext(accessed, opts).text).toContain('Local');
  expect(classify).toHaveBeenCalled();
});

it('checks both spellings and warns on an untrusted link to an injected global file', () => {
  const homeDir = mkdtempSync(join(homedir(), 'instructions-'));
  const root = join(homeDir, 'project');
  const global = join(homeDir, '.codebuddy');
  mkdirSync(root);
  mkdirSync(global);
  const target = join(global, 'AGENTS.md');
  writeFileSync(target, 'Global instructions');
  symlinkSync(global, join(root, '.codebuddy'), 'junction');
  const link = join(root, '.codebuddy', 'AGENTS.md');
  const classify = vi.spyOn(secrets, 'classifySecretPath');
  expect(instructionFileRefusal(link, root, false)).toContain('outside the project');
  expect(classify.mock.calls.map(([file]) => file)).toEqual([link, canonicalPath(target)]);
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'false');
  try {
    const result = resolveProjectContext({ cwd: root, projectRoot: root, homeDir, fileNames: ['AGENTS.md'] });
    expect(result.text.match(/Global instructions/g)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Instruction file refused (outside the project'));
  } finally {
    vi.unstubAllEnvs();
  }
});
