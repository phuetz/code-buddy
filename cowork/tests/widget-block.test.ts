import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps only same-origin access for measuring the script-free widget', () => {
  const source = readFileSync(new URL('../src/renderer/components/widgets/WidgetBlock.tsx', import.meta.url), 'utf8');
  const iframe = source.match(/<iframe\b[^>]*title="tool-result-widget"[^>]*>/)?.[0];
  expect(iframe?.match(/\bsandbox="([^"]*)"/)?.[1]?.split(/\s+/)).toEqual(['allow-same-origin']);
});
