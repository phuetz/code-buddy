import { Readable, Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { askProjectTrust } from '../../src/commands/project-trust-command.js';

vi.mock('../../src/security/project-trust.js', () => ({
  PROJECT_TRUST_ENV: 'CODEBUDDY_TRUST_PROJECT',
  describeProjectExecutableConfig: () => ['.env'],
  isProjectConfigTrusted: () => false,
}));

it('explains an environment-only decision without claiming a command will run', async () => {
  let text = '';
  const input = Readable.from(['n\n']);
  const output = new Writable({ write(chunk, _, done) { text += chunk; done(); } });
  expect(await askProjectTrust('fixture', { input, output })).toBe(false);
  expect(text).toContain('.env');
  expect(text).toContain('environment');
  expect(text).not.toContain('run commands');
});
