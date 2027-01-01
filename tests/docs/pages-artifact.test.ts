import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflow = readFileSync(join(repoRoot, '.github/workflows/pages.yml'), 'utf8');
const landing = readFileSync(join(repoRoot, 'index.html'), 'utf8');

/** Model the workflow's simple cp and cp -R commands without executing shell text. */
function artifactFiles(yaml: string): Set<string> {
  const files = new Set<string>();
  for (const line of yaml.split('\n')) {
    if (!line.trim().startsWith('cp ')) continue;
    const words = line.trim().split(/\s+/).slice(1);
    const destination = words.pop()!;
    const recursive = words[0] === '-R';
    if (recursive) words.shift();
    expect(destination).toMatch(/^\.pages-artifact\/(?:[^/]+\/)*$/);
    expect(words.length).toBeGreaterThan(0);
    for (const source of words) {
      const local = join(repoRoot, source);
      const target = posix.join(destination, posix.basename(source));
      const stat = statSync(local);
      if (stat.isFile()) {
        files.add(target);
      } else {
        expect(recursive && stat.isDirectory(), source).toBe(true);
        for (const child of readdirSync(local, { recursive: true, withFileTypes: true })) {
          if (!child.isFile()) continue;
          const suffix = relative(local, join(child.parentPath, child.name)).split(sep).join('/');
          files.add(posix.join(target, suffix));
        }
      }
    }
  }
  return files;
}

/** Local files that the landing page loads or links to. */
const referenced = [...landing.matchAll(/\s(?:src|href|poster)="([^"#?]+)/g)]
  .map((match) => match[1] ?? '')
  .filter((target) => target !== '' && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target));

describe('GitHub Pages artifact', () => {
  it('copies existing sources to the paths used by the landing page', () => {
    const files = artifactFiles(workflow);
    expect(files.has('.pages-artifact/index.html')).toBe(true);
    expect(referenced.length).toBeGreaterThan(0);
    expect(referenced.filter(target => !files.has(posix.join('.pages-artifact', target)))).toEqual([]);
  });

  it('rejects a misplaced SVG and a missing child of a copied directory', () => {
    const files = artifactFiles([
      'cp docs/assets/code-buddy-architecture.svg .pages-artifact/',
      'cp -R assets/site/lisa .pages-artifact/assets/site/',
    ].join('\n'));
    expect(files.has('.pages-artifact/docs/assets/code-buddy-architecture.svg')).toBe(false);
    expect(files.has('.pages-artifact/assets/site/lisa/presentation.jpg')).toBe(true);
    expect(files.has('.pages-artifact/assets/site/lisa/missing-child.jpg')).toBe(false);
  });
});
