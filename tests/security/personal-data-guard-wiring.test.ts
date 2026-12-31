/**
 * La garde personnelle et gitleaks sont branchés hors de `npm test`.
 * Le piège `--gitleaks-ignore-path /dev/null` est refusé avant tout téléchargement.
 */
import { readFileSync } from 'node:fs';
import { spawnBashScript } from '../setup/platform-fixtures.js';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { validationSteps, runValidation } from '../../scripts/validate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('branchement de la garde personnelle', () => {
  it('exécute les deux gardes dans validate, hors de npm test', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(manifest.scripts.test).toBe('vitest run');
    expect(manifest.scripts.validate).toBe('node scripts/validate.mjs');
    expect(validationSteps()).toContainEqual(['run', 'check:personal-data']);
    expect(validationSteps()).toContainEqual(['run', 'check:secrets']);
    expect(manifest.scripts['check:secrets']).toBe('node scripts/check-secrets.mjs');
    expect(validationSteps()).toContainEqual(['run', 'check:no-hardcoded-models']);
    expect(validationSteps()).toContainEqual(['run', 'check:package']);
    expect(manifest.scripts['check:personal-data']).toBe('node scripts/check-personal-data.mjs');
  });

  it('fige gitleaks dans la CI Linux et refuse /dev/null', () => {
    const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    expect(ci).toContain("matrix.os == 'ubuntu-24.04' && matrix.node-version == '22.x'");
    expect(ci).toContain('bash scripts/ci/gitleaks.sh');
    expect(ci).toContain('npm run check:personal-data');
    const wrapper = readFileSync(new URL('../../scripts/ci/gitleaks.sh', import.meta.url), 'utf8');
    expect(wrapper).toContain('551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb');
    expect(wrapper).toContain('8.30.1');
    expect(wrapper).toContain('archive --format=tar HEAD');
    expect(wrapper).toContain('--source .');
    expect(wrapper).not.toContain('--source "$ROOT"');
    const refused = spawnBashScript('scripts/ci/gitleaks.sh', ['--gitleaks-ignore-path', '/dev/null'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('/dev/null');
  });
});

it('reprise M-036 — les tests filtrés précèdent les gardes et tout échec reste bloquant', () => {
  const filter = ['tests/security/personal-data-guard-wiring.test.ts'];
  const spawn = vi.fn((_node, args) => ({ status: args.includes('check:personal-data') ? 1 : 0 }));
  expect(runValidation(filter, { npmPath: 'npm-cli.js', spawn, entry: () => 'dist/cli-boot.js' })).toBe(1);
  const calls = spawn.mock.calls.map(call => call[1].slice(1));
  const index = calls.findIndex(args => args[0] === 'test');
  expect(calls[index]).toEqual(['test', '--', ...filter]);
  expect(index).toBeLessThan(calls.findIndex(args => args.includes('check:secrets')));
  expect(index).toBeLessThan(calls.findIndex(args => args.includes('check:personal-data')));
});
it('continue les gardes même si les tests échouent et ne transforme pas leur échec en succès', () => {
  const spawn = vi.fn((_node, args) => ({ status: args.includes('test') ? 3 : 0 }));
  expect(runValidation(['tests/failure.test.ts'], { npmPath: 'npm-cli.js', spawn, entry: () => 'dist/cli-boot.js' })).toBe(3);
  expect(spawn.mock.calls.some(call => call[1].includes('check:personal-data'))).toBe(true);
});
