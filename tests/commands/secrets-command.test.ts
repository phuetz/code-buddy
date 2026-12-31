import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedHome } from '../helpers/isolated-home.js';

const home = createIsolatedHome('cli-vault-');
let vault: string;
let commands: typeof import('../../src/commands/cli/secrets-command.js');

beforeAll(async () => {
  vault = path.join(home.enter(), '.codebuddy', 'secrets', 'vault.enc');
  // The command binds its directory when imported.
  vi.resetModules();
  commands = await import('../../src/commands/cli/secrets-command.js');
});

afterAll(() => home.leave());

async function run(...args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
  commands.registerSecretsCommands(program);
  await program.parseAsync(['secrets', ...args], { from: 'user' });
}

describe('encrypted vault', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.stubEnv('CODEBUDDY_VAULT_KEY', randomUUID());
  });

  afterEach(async () => {
    await rm(vault, { force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates a missing vault and refuses to replace it with a different key', async () => {
    const originalKey = process.env.CODEBUDDY_VAULT_KEY;
    const value = randomUUID();
    await run('set', 'SAMPLE', value);
    const before = await readFile(vault);
    vi.stubEnv('CODEBUDDY_VAULT_KEY', randomUUID());
    await expect(run('set', 'SECOND', randomUUID())).rejects.toThrow(/vault/i);
    await expect(run('import-env')).rejects.toThrow(/vault/i);
    await expect(commands.peekSecret('SAMPLE', { CODEBUDDY_VAULT_KEY: process.env.CODEBUDDY_VAULT_KEY }))
      .rejects.toThrow(/vault/i);
    expect(await readFile(vault)).toEqual(before);
    expect(await commands.peekSecret('SAMPLE', { CODEBUDDY_VAULT_KEY: originalKey })).toBe(value);
  });

  it('rejects a damaged file on read and import', async () => {
    await mkdir(path.dirname(vault), { recursive: true });
    await writeFile(vault, 'incomplete');
    await expect(run('list')).rejects.toThrow(/vault/i);
    await expect(run('import-env')).rejects.toThrow(/vault/i);
    expect(await readFile(vault, 'utf8')).toBe('incomplete');
  });
});
