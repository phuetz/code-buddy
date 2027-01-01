import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';

it('runs the synchronous fallback from a Vite CJS bundle with unpacked Windows helpers', async () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'cowork worker-'));
  const main = 'dist-electron/main';
  const directory = path.join(temp, 'app.asar', main);
  const unpacked = path.join(temp, 'app.asar.unpacked', main);
  const helpers = ['windows-tree-worker', 'windows-tree-exit'];
  try {
    // Keep both directories CommonJS even with a TMPDIR inside the ESM checkout.
    writeFileSync(path.join(temp, 'package.json'), '{"type":"commonjs"}');
    await build({
      root: path.resolve('cowork'), configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
      resolve: { conditions: ['node'], mainFields: ['module', 'jsnext:main', 'jsnext'] },
      build: {
        outDir: directory, minify: false,
        lib: {
          entry: ['child-timeout', ...helpers].map(name => '../src/utils/' + name + '.ts'),
          formats: ['cjs'], fileName: () => '[name].js',
        },
        rollupOptions: { external: id => isBuiltin(id) },
      },
    });
    const config = readFileSync('cowork/vite.config.ts', 'utf8');
    const packaging = parse(readFileSync('cowork/electron-builder.yml', 'utf8'));
    expect(packaging.files).toContain('dist-electron/**/*');
    mkdirSync(unpacked, { recursive: true });
    for (const name of helpers) {
      expect(config).toContain('../src/utils/' + name + '.ts');
      expect(packaging.asarUnpack).toContain(main + '/' + name + '.js');
      renameSync(path.join(directory, name + '.js'), path.join(unpacked, name + '.js'));
    }
    const entry = path.join(directory, 'child-timeout.js');
    const { runWindowsCommandSync } = createRequire(import.meta.url)(entry);
    // Force the direct fallback even on a host with a functioning Job Object guard.
    const env = { SystemRoot: process.env.SystemRoot };
    vi.stubEnv('SystemRoot', undefined);
    const result = runWindowsCommandSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      input: 'entrée', timeout: 5000, env,
    });
    expect(result).toMatchObject({ status: 0, stdout: 'entrée', stderr: '' });
  } finally {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});
