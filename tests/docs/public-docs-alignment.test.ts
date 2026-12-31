import {
  buildHermesParityManifest,
  renderHermesParityManifestMarkdown,
} from '../../src/agent/hermes-parity-manifest.js';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

function read(path: string) {
  return readFileSync(path, 'utf8');
}

it('pins the same audit independently of the manifest generation date', () => {
  const manifest = buildHermesParityManifest('2030-01-01T00:00:00Z');
  const banner = 'Frozen audit (2026-07-06) · Hermes v2026.7.1 · OpenClaw 2026.6.11';
  expect(read('docs/hermes-openclaw-parity.md').split('\n').slice(0, 4).join('\n')).toContain(banner);
  expect(renderHermesParityManifestMarkdown(manifest).split('\n').slice(0, 4).join('\n')).toContain(banner);
  expect(manifest.officialSource).toMatchObject({
    auditDate: '2026-07-06', latestTagObserved: 'v2026.7.1', openClawVersion: '2026.6.11',
  });
});

it('limits the shadow gate to the three file tools and excludes shell writes', () => {
  const doc = read('docs/cb2/shadow-workspace.md');
  for (const name of ['text-editor', 'multi-edit', 'apply-patch']) {
    expect(read('src/tools/' + name + '.ts')).toContain('await maybeReviewGatedWrite(');
    expect(doc).toContain(name);
  }
  expect(doc).toContain('maybeReviewGatedWrite');
  expect(doc).toMatch(/shell commands bypass this gate/i);
});

it('dates the comparison and ties the two parity columns to the audited versions', () => {
  const doc = read('docs/honest-comparison.md');
  const rows = doc.split('\n').filter(line => line.startsWith('|'));
  expect(rows[0]).toMatch(/\|\s*Hermes\s*\|\s*OpenClaw\s*\|/);
  expect(rows.length).toBeGreaterThan(2);
  for (const row of rows) expect(row.split('|')).toHaveLength(rows[0]!.split('|').length);
  expect(doc).toContain('hermes-openclaw-parity.md');
  for (const anchor of ['2026-07-06', 'v2026.7.1', '2026.6.11']) expect(doc).toContain(anchor);
  expect(doc).toContain('2026-12-15');
});

it('distinguishes IDE scaffolds from packaged extensions', () => {
  const gradle = read('jetbrains-plugin/build.gradle.kts');
  const doc = read('docs/install.md');
  expect(gradle).toContain('sinceBuild.set("241")');
  expect(gradle).toContain('untilBuild.set("243.*")');
  expect(doc).toMatch(/JetBrains.*demo.*241[–-]243/i);
  expect(doc).toMatch(/no packaged VS Code extension/i);
  for (const file of ['jetbrains-plugin', 'vscode-extension']) {
    expect(read('src/ide/' + file + '.ts')).toMatch(/scaffold/i);
  }
});
