import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readTrackedTextFile, trackedTextFiles } from '../helpers/tracked-text-files.js';

const temporary: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'privacy-files-'));
  temporary.push(root);
  return root;
}
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('périmètre de la garde des données privées', () => {
  it('lit une archive sans Git, y compris les noms avec espaces, sans dépendances générées', () => {
    const root = fixture();
    mkdirSync(join(root, 'src'));
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'src', 'avec espace.ts'), 'export const example = true;');
    writeFileSync(join(root, 'node_modules', 'generated.txt'), 'ignored');
    writeFileSync(join(root, 'image.bin'), Buffer.from([0, 1, 2]));
    expect(trackedTextFiles(root)).toEqual(['image.bin', 'src/avec espace.ts']);
    expect(trackedTextFiles(root, ['docs/'])).toEqual([]);
  });

  it.each(['source.ts', 'native.exe'])('balaye %s malgré un NUL et conserve un chemin après 8192 octets', (file) => {
    const root = fixture();
    const privatePath = ['/', 'home', '/', 'pat', 'rice', '/cache'].join('');
    writeFileSync(join(root, file), Buffer.concat([
      Buffer.from([0, 1, 2]), Buffer.alloc(9000, 32), Buffer.from(privatePath),
    ]));
    expect(trackedTextFiles(root)).toEqual([file]);
    expect(readTrackedTextFile(join(root, file))).toContain(privatePath);
  });

  it('retrouve un chemin UTF-16 noyé dans un binaire, aux deux alignements', () => {
    const root = fixture();
    const privatePath = ['C:', '\\', 'Users', '\\', 'pat', 'ri', '\\', 'cache'].join('');
    for (const offset of [0, 1]) {
      const file = `native-${offset}.exe`;
      writeFileSync(join(root, file), Buffer.concat([
        Buffer.alloc(9000 + offset, 32),
        Buffer.from(privatePath, 'utf16le'), Buffer.from([255]),
      ]));
      expect(trackedTextFiles(root)).toContain(file);
      expect(readTrackedTextFile(join(root, file))).toContain(privatePath);
    }
  });

  it.each(['utf-16le', 'utf-16be'] as const)('inclut et décode %s avec ou sans BOM', (encoding) => {
    const root = fixture();
    const text = ['/', 'Users', '/', 'pat', 'rice', '/x'].join('');
    const data = Buffer.from(text, 'utf16le');
    if (encoding === 'utf-16be') data.swap16();
    const bom = encoding === 'utf-16le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]);
    writeFileSync(join(root, 'with-bom.txt'), Buffer.concat([bom, data]));
    writeFileSync(join(root, 'without-bom.txt'), data);
    expect(trackedTextFiles(root)).toEqual(['with-bom.txt', 'without-bom.txt']);
    for (const file of trackedTextFiles(root)) expect(readTrackedTextFile(join(root, file))).toBe(text);
  });

  it('contrôle les fichiers suivis même dans target, et ignore les fichiers locaux ignorés', () => {
    const root = fixture();
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    mkdirSync(join(root, 'target'));
    writeFileSync(join(root, 'target', 'build-paths.txt'), 'build paths');
    // One named add, then mark the directory ignored. The tracked file must remain covered.
    execFileSync('git', ['add', '--', 'target/build-paths.txt'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'target/\n');
    writeFileSync(join(root, 'target', 'local.txt'), 'ignored');
    expect(trackedTextFiles(root)).toEqual(['.gitignore', 'target/build-paths.txt']);
  });
});
