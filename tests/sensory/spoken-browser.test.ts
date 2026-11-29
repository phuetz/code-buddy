import { expect, it } from 'vitest';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
it('runs the shared renderer in a browser bundle without Node globals', async () => {
  const bundle = await build({ entryPoints: ['src/conversation/output-presentation.ts'], bundle: true, write: false, platform: 'browser', format: 'cjs' });
  const module = { exports: {} as { renderOutput: (text: string, mode: string) => string } };
  runInNewContext(bundle.outputFiles[0]!.text, { module, exports: module.exports, Intl, Date });
  expect(module.exports.renderOutput('**20:00** https://exemple.invalid', 'spoken')).toBe('vingt heures');
  expect(module.exports.renderOutput('**20:00** https://exemple.invalid', 'written')).toBe('**20:00** https://exemple.invalid');
});
