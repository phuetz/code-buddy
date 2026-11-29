import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const privateWindowsRoot = new RegExp(String.raw`[A-Z]:\\(?:Users|${['Cascade', 'Projects'].join('')})\\`, 'i');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const repositoryLinkPrefixes = [
  `https://github.com/phuetz/code-buddy/blob/v${version}/`,
  `https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v${version}/`,
];
const screenshotGalleryDir = path.join(repoRoot, 'docs', 'screenshots');
const publicScreenshotDocs = [
  path.join(repoRoot, 'README.md'),
] as const;
const publicAnchorDocs = [
  path.join(repoRoot, 'README.md'),
  path.join(repoRoot, 'cowork', 'README.md'),
] as const;
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegPrefix = Buffer.from([0xff, 0xd8, 0xff]);

function sourceRelativeTarget(sourceFile: string, target: string): string {
  const prefix = repositoryLinkPrefixes.find((candidate) => target.startsWith(candidate));
  if (!prefix) return target;
  const [repoPath = '', fragment] = target.slice(prefix.length).split('#');
  const relative = path.relative(path.dirname(sourceFile), path.resolve(repoRoot, repoPath));
  return fragment ? `${relative}#${fragment}` : relative;
}

function localImageTargets(sourceFile: string, text: string): string[] {
  const markdownTargets = Array.from(
    text.matchAll(/!\[[^\]]*]\(([^)]+)\)/g),
    (match) => match[1].trim()
  );
  const htmlTargets = Array.from(
    text.matchAll(/<img\s+[^>]*src=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1].trim()
  );

  return [...markdownTargets, ...htmlTargets]
    .map((target) => sourceRelativeTarget(sourceFile, target))
    .filter((target) => target && !/^(?:https?:|mailto:|#)/i.test(target));
}

function localReferenceTargets(sourceFile: string, text: string): string[] {
  const markdownTargets = Array.from(
    text.matchAll(/!?\[[^\]]*]\(([^)]+)\)/g),
    (match) => match[1].trim()
  );
  const htmlTargets = Array.from(
    text.matchAll(/<(?:a|img)\s+[^>]*(?:href|src)=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1].trim()
  );

  return [...markdownTargets, ...htmlTargets]
    .map((target) => sourceRelativeTarget(sourceFile, target))
    .filter((target) => target && !/^(?:https?:|mailto:|#|data:)/i.test(target));
}

function localAnchorTargets(sourceFile: string, text: string): string[] {
  const markdownTargets = Array.from(
    text.matchAll(/!?\[[^\]]*]\(([^)]+)\)/g),
    (match) => match[1].trim()
  );
  const htmlTargets = Array.from(
    text.matchAll(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>/gi),
    (match) => match[1].trim()
  );

  return [...markdownTargets, ...htmlTargets]
    .map((target) => sourceRelativeTarget(sourceFile, target))
    .filter((target) => target.includes('#') && !/^(?:https?:|mailto:|data:)/i.test(target));
}

function expectResolvableLocalReference(sourceFile: string, target: string): void {
  const [pathTarget] = target.split('#');
  if (!pathTarget) return;

  const label = `${sourceFile} -> ${target}`;
  expect(path.isAbsolute(pathTarget), label).toBe(false);
  expect(fs.existsSync(path.resolve(path.dirname(sourceFile), pathTarget)), label).toBe(true);
}

function githubHeadingSlug(title: string, seen: Map<string, number>): string {
  let slug = title
    .replace(/\s+#+$/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/<[^>]*>/g, '')
    .trim()
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

  const count = seen.get(slug) ?? 0;
  seen.set(slug, count + 1);
  if (count > 0) slug = `${slug}-${count}`;
  return slug;
}

function anchorsInMarkdown(filePath: string): Set<string> {
  const text = fs.readFileSync(filePath, 'utf8');
  const anchors = new Set<string>();
  const seenHeadingSlugs = new Map<string, number>();

  for (const match of text.matchAll(/\sid=["']([^"']+)["']/gi)) {
    anchors.add(match[1]);
  }

  for (const line of text.split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) anchors.add(githubHeadingSlug(match[2], seenHeadingSlugs));
  }

  return anchors;
}

function expectResolvableLocalAnchor(sourceFile: string, target: string): void {
  const [pathTarget, fragment] = target.split('#');
  if (!fragment) return;

  const targetFile = pathTarget
    ? path.resolve(path.dirname(sourceFile), pathTarget)
    : sourceFile;
  const label = `${sourceFile} -> ${target}`;
  const normalizedFragment = decodeURIComponent(fragment);

  expect(path.isAbsolute(pathTarget), label).toBe(false);
  expect(fs.existsSync(targetFile), label).toBe(true);
  expect(anchorsInMarkdown(targetFile).has(normalizedFragment), label).toBe(true);
}

function expectValidPublicImage(sourceFile: string, target: string): void {
  const [pathTarget] = target.split('#');
  const label = `${sourceFile} -> ${target}`;
  const filePath = path.resolve(path.dirname(sourceFile), pathTarget);
  const extension = path.extname(filePath).toLowerCase();

  expect(path.isAbsolute(pathTarget), label).toBe(false);
  expect(fs.existsSync(filePath), label).toBe(true);

  const bytes = fs.readFileSync(filePath);
  expect(bytes.length, label).toBeGreaterThan(1_000);

  if (extension === '.png') {
    expect(bytes.subarray(0, pngSignature.length).equals(pngSignature), label).toBe(true);
    expect(bytes.readUInt32BE(16), label).toBeGreaterThanOrEqual(32);
    expect(bytes.readUInt32BE(20), label).toBeGreaterThanOrEqual(24);
    return;
  }

  if (extension === '.jpg' || extension === '.jpeg') {
    expect(bytes.subarray(0, jpegPrefix.length).equals(jpegPrefix), label).toBe(true);
    return;
  }

  if (extension === '.gif') {
    // Animated demo captures (GIF87a/GIF89a) — width/height live in the
    // logical screen descriptor, little-endian at offsets 6 and 8.
    expect(bytes.subarray(0, 3).toString('ascii'), label).toBe('GIF');
    expect(bytes.readUInt16LE(6), label).toBeGreaterThanOrEqual(32);
    expect(bytes.readUInt16LE(8), label).toBeGreaterThanOrEqual(24);
    return;
  }

  if (extension === '.webp') {
    // Infographics (README/site). RIFF container: 'RIFF' <size> 'WEBP'; a real
    // image is far larger than a stub and starts with the VP8/VP8L/VP8X chunk.
    expect(bytes.subarray(0, 4).toString('ascii'), label).toBe('RIFF');
    expect(bytes.subarray(8, 12).toString('ascii'), label).toBe('WEBP');
    expect(bytes.subarray(12, 15).toString('ascii'), label).toBe('VP8');
    return;
  }

  if (extension === '.svg') {
    // Vector diagrams (e.g. buddy-sense architecture). GitHub renders committed
    // SVGs; validate it's real SVG markup with a viewBox/size, not a stray file.
    const head = bytes.subarray(0, 600).toString('utf8');
    expect(/<svg[\s>]/i.test(head), label).toBe(true);
    expect(/viewBox|width=/i.test(head), label).toBe(true);
    return;
  }

  throw new Error(`Unsupported public screenshot extension: ${label}`);
}

describe('public README screenshots', () => {
  it('keeps GitHub-visible README local links resolvable', () => {
    const targetsByFile = new Map<string, string[]>();

    for (const file of publicScreenshotDocs) {
      const text = fs.readFileSync(file, 'utf8');
      const targets = localReferenceTargets(file, text);
      targetsByFile.set(file, targets);

      for (const target of targets) {
        expectResolvableLocalReference(file, target);
      }
    }

    // GK31: the public README is a short page, not a catalog. Links must
    // resolve; the old "more than 30" floor would force filler.
    expect(targetsByFile.get(path.join(repoRoot, 'README.md'))?.length).toBeGreaterThan(0);
  });

  it('keeps GitHub-visible README anchor links resolvable', () => {
    const anchorCountsByFile = new Map<string, number>();

    for (const file of publicAnchorDocs) {
      const text = fs.readFileSync(file, 'utf8');
      const targets = localAnchorTargets(file, text);
      anchorCountsByFile.set(file, targets.length);

      for (const target of targets) {
        expectResolvableLocalAnchor(file, target);
      }
    }

    expect(anchorCountsByFile.get(path.join(repoRoot, 'README.md'))).toBeGreaterThan(0);
    expect(anchorCountsByFile.get(path.join(repoRoot, 'cowork', 'README.md'))).toBe(6);
  });

  it('keeps screenshot gallery text free of personal workstation details', () => {
    for (const file of publicScreenshotDocs) {
      const text = fs.readFileSync(file, 'utf8');

      expect(text, file).not.toMatch(/\bPatrice\b/i);
      expect(text, file).not.toContain('patrice.huetz');
      expect(text, file).not.toMatch(privateWindowsRoot);
      expect(text, file).not.toMatch(/\/(?:Users|home)\/[^\s`]+/);
    }
  });

  it('keeps all GitHub-visible README screenshots resolvable and valid images', () => {
    const targetsByFile = new Map<string, string[]>();

    for (const file of publicScreenshotDocs) {
      const text = fs.readFileSync(file, 'utf8');
      const targets = localImageTargets(file, text);
      targetsByFile.set(file, targets);

      for (const target of targets) {
        expectValidPublicImage(file, target);
      }
    }

    const readmeImages = targetsByFile.get(path.join(repoRoot, 'README.md')) ?? [];
    expect(readmeImages.length).toBeGreaterThan(0);
    expect(readmeImages.length).toBeLessThan(10);
  });

  it('does not ship the private screenshot gallery', () => {
    expect(fs.existsSync(screenshotGalleryDir)).toBe(false);
  });
  it('does not ship the route capture retired after the OCR audit', () => {
    expect(fs.existsSync(path.join(repoRoot, 'docs/assets/readme/video-studio-route-tool.png'))).toBe(false);
  });
});
