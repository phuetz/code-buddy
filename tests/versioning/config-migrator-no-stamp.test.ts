/**
 * E1-24 prerequisite: with no transform between the file's version and the
 * target, `migrate()` stamped `_version` anyway (and made a backup). A
 * transform registered later inside that range then never ran on that file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConfigMigrator } from '../../src/versioning/config-migrator.js';
import { removeTestDir } from '../helpers/tmp.js';

describe('ConfigMigrator without an applicable transform', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-config-migrator-'));
  });

  afterEach(() => removeTestDir(dir));

  it('leaves the file, its version and the backups untouched, so a later transform still applies', async () => {
    const file = path.join(dir, 'settings.json');
    const original = JSON.stringify({ maxToolRounds: 40 });
    fs.writeFileSync(file, original);
    const migrator = new ConfigMigrator({ configDir: dir, backupDir: path.join(dir, 'backups') });

    const first = await migrator.migrate('2.3.0');
    expect(first).toMatchObject({ success: true, fromVersion: '0.0.0', toVersion: '0.0.0', transformsApplied: 0 });
    expect(first.backup).toBeUndefined();
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    expect(fs.readdirSync(path.join(dir, 'backups'))).toEqual([]);

    migrator.registerTransform({
      version: '2.1.0',
      name: 'max-rounds',
      description: 'maxToolRounds → maxRounds',
      transform: ({ maxToolRounds, ...rest }) => ({ ...rest, maxRounds: maxToolRounds }),
    });
    const second = await migrator.migrate('2.3.0');
    expect(second.transformsApplied).toBe(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ maxRounds: 40, _version: '2.3.0' });
    expect(second.backup).toBeDefined();
    migrator.dispose();
  });
});
