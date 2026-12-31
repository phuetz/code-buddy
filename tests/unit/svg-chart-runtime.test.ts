import { expect, it } from 'vitest';
import { generateBarChartSVG } from '../../src/renderers/charts/bar-chart.js';

it('renders a bar chart with the installed d3-node package', () => {
  const svg = generateBarChartSVG({ values: [{ label: 'Matrix', value: 7 }] }, { width: 240, height: 160 });
  expect(svg).toMatch(/^<svg /);
  expect(svg).toContain('width="240"');
  expect(svg).toContain('Matrix');
  expect(svg).not.toContain('NaN');
});
