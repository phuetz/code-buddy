import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version as string;
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const BOOT = path.join(ROOT, 'src', 'cli-boot.ts');
const INDEX = path.join(ROOT, 'src', 'index.ts');

function run(
  entry: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [TSX, entry, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_NO_WARNINGS: '1',
      NO_COLOR: '1',
      CODEBUDDY_DISABLE_MCP: 'true',
      ...extraEnv,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('cli-boot', () => {
  it('prints the same version as the Commander program for --version and -V', () => {
    const viaBoot = run(BOOT, ['--version']);
    const viaFlag = run(BOOT, ['-V']);
    const viaIndex = run(INDEX, ['--version']);

    expect(viaBoot.status).toBe(0);
    expect(viaFlag.status).toBe(0);
    expect(viaIndex.status).toBe(0);
    expect(viaBoot.stdout).toBe(viaIndex.stdout);
    expect(viaFlag.stdout).toBe(viaIndex.stdout);
    expect(viaBoot.stdout).toBe(`${VERSION}\n`);
  });

  it('keeps whoami output identical when launched through the thin entry', () => {
    const viaBoot = run(BOOT, ['whoami']);
    const viaIndex = run(INDEX, ['whoami']);

    expect(viaBoot.status).toBe(viaIndex.status);
    expect(viaBoot.stdout).toBe(viaIndex.stdout);
  });

  /*
   * Plancher d'exécution : une série Node en fin de vie (< 22) est refusée avant
   * tout chargement, et le message donne le minimum réellement supporté
   * (`engines.node`). Une 22.x sous le correctif de sécurité démarre encore :
   * `buddy doctor` l'avertit et la garde d'installation la refuse.
   */
  describe('runtime floor', () => {
    const scratch = makeTmpDir('cli-boot-node-floor-');
    afterAll(() => removeTmpDir(scratch));

    function runAs(nodeVersion: string, args: string[]) {
      const preload = path.join(scratch, `node-${nodeVersion}.cjs`);
      writeFileSync(
        preload,
        `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(nodeVersion)}, configurable: true });\n`,
      );
      // NODE_OPTIONS reaches the child that tsx spawns; forward slashes keep the
      // quoted Windows path intact.
      return run(BOOT, args, { NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"` });
    }

    it.each(['20.20.2', '21.7.3'])('refuses end-of-life Node %s with the supported minimum', version => {
      const result = runAs(version, ['--version']);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(`Code Buddy requires Node.js >=22.23.4 (found ${version})`);
    });

    it('still starts on Node 22 below the security patch (doctor warns, install gate refuses)', () => {
      const result = runAs('22.23.3', ['--version']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${VERSION}\n`);
    });
  });

  /*
   * Les cas ci-dessus passent par tsx sur les sources. Or `package.json#bin`
   * pointe sur `dist/cli-boot.js` : c'est ce fichier-là que l'utilisateur
   * exécute. On le vérifie donc directement quand la construction est
   * présente, sans transpileur intermédiaire.
   */
  it('runs the built entry point named by package.json#bin', () => {
    const built = path.join(ROOT, 'dist', 'cli-boot.js');
    if (!existsSync(built)) {
      // Pas de dist : rien à vérifier ici, et surtout rien à revendiquer.
      return;
    }
    const result = spawnSync(process.execPath, [built, '--version'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, NODE_NO_WARNINGS: '1', NO_COLOR: '1', CODEBUDDY_DISABLE_MCP: 'true' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${VERSION}\n`);
  });
});
