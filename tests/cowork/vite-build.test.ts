import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { build, normalizePath } from 'vite';
import { expect, it } from 'vitest';

it('keeps Node builtins out of the Cowork renderer, including shared and lazy imports', async () => {
  const ui = normalizePath(path.resolve('cowork/src'));
  const core = normalizePath(path.resolve('src'));
  // Compile the actual import sites, including re-exports in shared/. Vite
  // strips type-only imports. Skip unrelated React components and packages.
  const input = globSync('{renderer,shared}/**/*.{ts,tsx,js,jsx}', { cwd: ui })
    .filter(file => !/\.(test|spec)\./.test(file))
    .map(file => path.join(ui, file))
    .filter(file => /@codebuddy\/|\.\.\/src\/|node:/.test(readFileSync(file, 'utf8')));
  const visited = new Set<string>();
  const forbidden = new Set<string>();
  await build({
    configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
    resolve: { alias: { '@codebuddy': core } },
    plugins: [{
      name: 'check-renderer-imports',
      enforce: 'pre',
      resolveId(id, importer) {
        if (isBuiltin(id) || id.startsWith('node:') || id === 'electron') {
          forbidden.add(id + ' from ' + importer);
          return { id, external: true };
        }
        if (importer?.startsWith(ui + '/')) {
          const target = normalizePath(path.resolve(path.dirname(importer), id));
          if (!target.startsWith(core + '/')) return { id, external: true };
        }
      },
      moduleParsed({ id }) {
        if (id.startsWith(core + '/')) visited.add(id.slice(core.length + 1));
      },
    }],
    build: {
      write: false, minify: false, target: 'esnext',
      rollupOptions: { input },
    },
  });
  expect([...visited]).toEqual(expect.arrayContaining([
    'fleet/dispatch-profile.ts', 'conversation/conversation-orchestrator.ts',
  ]));
  expect([...forbidden]).toEqual([]);
});
