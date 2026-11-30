import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

const root = new URL('../../', import.meta.url);

// Évalue l'obligation dans les expressions SPDX : AND cumule les contraintes,
// OR offre une alternative. Les exceptions restent signalées conservativement.
function imposesGpl(expression: string): boolean {
  if (!/\bA?GPL-/u.test(expression)) return false;
  const tokens = expression.match(/\(|\)|[^\s()]+/gu) ?? [];
  let index = 0;
  function term(): boolean {
    if (tokens[index] === '(') {
      index++;
      const value = alternatives();
      if (tokens[index++] !== ')') throw new Error(`Expression SPDX invalide : ${expression}`);
      return value;
    }
    const license = tokens[index++];
    if (!license || ['AND', 'OR', 'WITH', ')'].includes(license)) throw new Error(`Expression SPDX invalide : ${expression}`);
    if (tokens[index] === 'WITH') {
      index++;
      if (!tokens[index++] || ['AND', 'OR', ')'].includes(tokens[index - 1]!)) throw new Error(`Exception SPDX invalide : ${expression}`);
    }
    return /^A?GPL-/u.test(license);
  }
  function conjunctions(): boolean {
    let value = term();
    while (tokens[index] === 'AND') {
      index++;
      const right = term();
      value = value || right;
    }
    return value;
  }
  function alternatives(): boolean {
    let value = conjunctions();
    while (tokens[index] === 'OR') {
      index++;
      const right = conjunctions();
      value = value && right;
    }
    return value;
  }
  const result = alternatives();
  if (index !== tokens.length) throw new Error(`Expression SPDX invalide : ${expression}`);
  return result;
}

const EXPLICIT_WHATSAPP_CONNECTOR = '@whiskeysockets/baileys';
const WHATSAPP_CONNECTOR_GPL_NAMES = new Set(['libsignal', '@whiskeysockets/libsignal-node']);

/** GPL is refused, except libsignal when the operator explicitly installed Baileys. */
function unexpectedCompulsoryGpl(
  packages: Array<{ name?: string; license: string }>,
): Array<{ name?: string; license: string }> {
  const connectorExplicit = packages.some((pkg) => pkg.name === EXPLICIT_WHATSAPP_CONNECTOR);
  return packages.filter((pkg) => {
    if (!imposesGpl(pkg.license)) return false;
    return !(connectorExplicit && typeof pkg.name === 'string' && WHATSAPP_CONNECTOR_GPL_NAMES.has(pkg.name));
  });
}

const expressions = [
  ['GPL-3.0', true],
  ['AGPL-3.0-only', true],
  ['Apache-2.0 AND GPL-3.0', true],
  ['(Apache-2.0 AND GPL-3.0)', true],
  ['MIT OR GPL-3.0-or-later', false],
  ['(MIT OR GPL-3.0-or-later)', false],
  ['(MIT AND GPL-3.0) OR (Apache-2.0 AND AGPL-3.0-only)', true],
  ['MIT AND (GPL-3.0 OR Apache-2.0)', false],
  ['GPL-3.0 OR (MIT AND Apache-2.0)', false],
  ['MIT AND GPL-3.0 OR Apache-2.0', false],
  ['MIT OR Apache-2.0 AND GPL-3.0', false],
  ['GPL-2.0-only WITH Classpath-exception-2.0', true],
  ['Apache-2.0 AND LGPL-3.0-or-later', false],
] as const;

describe('expressions de licence composées', () => {
  it.each(expressions)('%s : obligation GPL = %s', (expression, expected) => {
    expect(imposesGpl(expression)).toBe(expected);
  });
});

describe('installation standard sans connecteur WhatsApp', () => {
  it('ne tire pas Baileys ou libsignal par les manifestes et le lockfile', () => {
    const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
    for (const section of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
      expect(manifest[section]?.['@whiskeysockets/baileys']).toBeUndefined();
    }
    const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
    const compulsoryCopyleft = Object.entries(lock.packages as Record<string, { license?: string }>)
      .filter(([, pkg]) => imposesGpl(pkg.license ?? ''))
      .map(([path]) => path);
    expect(compulsoryCopyleft).toEqual([]);
    expect(Object.keys(lock.packages).filter((path) => /node_modules\/(?:@whiskeysockets\/baileys|libsignal)(?:\/|$)/u.test(path)))
      .toEqual([]);
  });
});

it('contrôle aussi les manifestes du véritable arbre installé', () => {
  const inventory = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('scripts/audit-installed-licenses.mjs', root))], { encoding: 'utf8' })) as {
    total: number; packages: Array<{ name?: string; path: string; license: string }>;
  };
  expect(inventory.total).toBeGreaterThan(0);
  expect(unexpectedCompulsoryGpl(inventory.packages)).toEqual([]);
});

describe('activation explicite de WhatsApp', () => {
  const scratch: string[] = [];
  afterEach(() => {
    while (scratch.length > 0) removeTestDir(scratch.pop());
  });

  function writePackage(directory: string, name: string, license: string): void {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', license }));
  }

  function inventory(rootDir: string): Array<{ name?: string; license: string }> {
    const script = fileURLToPath(new URL('scripts/audit-installed-licenses.mjs', root));
    const parsed = JSON.parse(execFileSync(process.execPath, [script, rootDir], { encoding: 'utf8' })) as {
      packages: Array<{ name?: string; license: string }>;
    };
    return parsed.packages;
  }

  it('tolère uniquement libsignal quand Baileys est installé, et le refuse sinon', () => {
    const base = mkdtempSync(path.join(repoScratchRoot(fileURLToPath(root)), 'wa-gpl-'));
    scratch.push(base);

    const activated = path.join(base, 'activated');
    writePackage(path.join(activated, 'node_modules', '@whiskeysockets', 'baileys'), '@whiskeysockets/baileys', 'MIT');
    writePackage(path.join(activated, 'node_modules', 'libsignal'), 'libsignal', 'GPL-3.0');
    writePackage(
      path.join(activated, 'node_modules', '@whiskeysockets', 'libsignal-node'),
      '@whiskeysockets/libsignal-node',
      'GPL-3.0',
    );
    writePackage(path.join(activated, 'node_modules', 'jszip'), 'jszip', '(MIT OR GPL-3.0-or-later)');
    expect(unexpectedCompulsoryGpl(inventory(activated))).toEqual([]);

    const plain = path.join(base, 'plain');
    writePackage(path.join(plain, 'node_modules', 'libsignal'), 'libsignal', 'GPL-3.0');
    expect(unexpectedCompulsoryGpl(inventory(plain)).map((pkg) => pkg.name)).toEqual(['libsignal']);

    const extra = path.join(base, 'extra');
    writePackage(path.join(extra, 'node_modules', '@whiskeysockets', 'baileys'), '@whiskeysockets/baileys', 'MIT');
    writePackage(path.join(extra, 'node_modules', 'libsignal'), 'libsignal', 'GPL-3.0');
    writePackage(path.join(extra, 'node_modules', 'other-gpl'), 'other-gpl', 'GPL-3.0');
    expect(unexpectedCompulsoryGpl(inventory(extra)).map((pkg) => pkg.name)).toEqual(['other-gpl']);
  });
});
