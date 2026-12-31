/**
 * The marketplace prepares its folder in the background when a session starts.
 * A profile that cannot be written must not become an unhandled rejection: the
 * command line treats one as a crash and stops the session.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PluginMarketplace } from '../../src/plugins/marketplace.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

let root: string;
const unhandled: unknown[] = [];
const record = (reason: unknown) => { unhandled.push(reason); };

beforeEach(() => {
  root = makeTmpDir('marketplace-profile-');
  unhandled.length = 0;
  process.on('unhandledRejection', record);
});
afterEach(async () => {
  process.off('unhandledRejection', record);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await removeTmpDirAsync(root);
});

it('warns and stays usable when its folder cannot be created', async () => {
  const file = path.join(root, 'a-file');
  fs.writeFileSync(file, '');
  vi.stubEnv('CODEBUDDY_HOME', path.join(file, 'profile'));
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

  const marketplace = new PluginMarketplace({ autoUpdate: false });
  await vi.waitFor(() => { expect(warn.mock.calls.length + unhandled.length).toBeGreaterThan(0); });
  await new Promise(resolve => setImmediate(resolve));

  expect(unhandled).toEqual([]);
  expect(String(warn.mock.calls[0]?.[0])).toContain('Plugin folder unavailable');
  expect(marketplace.getTools()).toEqual([]);
  marketplace.dispose();
});
