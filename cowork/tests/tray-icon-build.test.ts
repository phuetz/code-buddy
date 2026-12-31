import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const scriptPath = path.resolve(process.cwd(), 'scripts/build-tray-icon.js');
const builderConfigPath = path.resolve(process.cwd(), 'electron-builder.yml');

describe('tray icon build helper', () => {
  it('does not fail Windows builds when the optional PNG source is absent but the ICO exists', () => {
    const output = execFileSync(process.execPath, [scriptPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    expect(output).toContain('using existing tray-icon.ico');
    expect(fs.existsSync(path.resolve(process.cwd(), 'resources/tray-icon.ico'))).toBe(true);
  });

  it('does not require the optional tray PNG in Windows extraResources', () => {
    const builderConfig = fs.readFileSync(builderConfigPath, 'utf8');
    const winSection = builderConfig.split('\nmac:')[0] ?? builderConfig;

    expect(winSection).toContain('resources/tray-icon.ico');
    expect(winSection).not.toContain('resources/tray-icon.png');
  });

  it('ships the macOS menu bar icon and refuses to package without it', () => {
    const macSection = fs.readFileSync(builderConfigPath, 'utf8').split('\nmac:')[1] ?? '';
    for (const [name, size] of [['tray-iconTemplate.png', 22], ['tray-iconTemplate@2x.png', 44]] as const) {
      const file = path.resolve(process.cwd(), 'resources', name);
      const png = fs.readFileSync(file);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
      expect(macSection).toContain(`resources/${name}`);
      // The general *.png rule had kept it out of the repository, hence out of the package.
      // 1 means « not ignored »; 128 means that Git failed. --no-index: a tracked file is never reported otherwise.
      expect(spawnSync('git', ['check-ignore', '--no-index', '-q', file]).status).toBe(1);
    }
    const { buildCheckList } = createRequire(import.meta.url)('../scripts/pre-build-check.js');
    for (const name of ['tray-iconTemplate.png', 'tray-iconTemplate@2x.png']) {
      expect(buildCheckList('darwin', 'arm64')).toContainEqual(
        expect.objectContaining({ relPath: `resources/${name}`, type: 'file', severity: 'fatal' }));
    }
  });

  it('packages built-in skills only when they actually ship in the repo', () => {
    const builderConfig = fs.readFileSync(builderConfigPath, 'utf8');

    // Bundled Agent Skills became a feature (commit 412f6db2): referencing
    // .claude/skills in extraResources is fine as long as the directory
    // really exists with SKILL.md entries — referencing an absent folder is
    // what used to break Windows packaging.
    if (builderConfig.includes('.claude/skills')) {
      const skillsRoot = path.resolve(process.cwd(), '.claude/skills');
      expect(fs.existsSync(skillsRoot)).toBe(true);
      const skillDirs = fs
        .readdirSync(skillsRoot)
        .filter((entry) => fs.existsSync(path.join(skillsRoot, entry, 'SKILL.md')));
      expect(skillDirs.length).toBeGreaterThanOrEqual(5);
    }
  });

  it('does not ask electron-builder to rebuild optional native accelerators', () => {
    const builderConfig = fs.readFileSync(builderConfigPath, 'utf8');

    expect(builderConfig).toContain('npmRebuild: false');
    expect(builderConfig).toContain('better-sqlite3 is rebuilt by postinstall');
  });
});
