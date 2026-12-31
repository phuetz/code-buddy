import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync } from 'fs';
import { join, posix } from 'path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'os';
import { decodeHTML } from 'entities';
import { marked } from 'marked';
import {
  auditPackContents,
  DEFAULT_ALLOWED_PREFIXES,
  FORBIDDEN_PATTERNS,
  FORBIDDEN_PERSONAL_PATTERNS,
  FORBIDDEN_PERSONAL_DIGESTS,
} from '../../src/security/pack-contents-policy.js';

const PROJECT_ROOT = join(__dirname, '..', '..');
// npm pack scans thousands of files and can exceed Vitest's default 20 s under load.
const NPM_PACK_TEST_TIMEOUT_MS = 120_000;

function npmPackDryRun(cwd: string): string {
  const onWindows = process.platform === 'win32';
  const command = onWindows ? process.env.ComSpec || process.env.COMSPEC || 'cmd.exe' : 'npm';
  const args = onWindows
    ? ['/d', '/s', '/c', 'npm.cmd pack --dry-run --json --ignore-scripts']
    : ['pack', '--dry-run', '--json', '--ignore-scripts'];
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
}

function brokenPackagedDocLinks(files: string[]): string[] {
  const targets = new Set(files);
  for (const file of files) {
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) {
      targets.add(dir);
    }
  }

  const broken: string[] = [];
  for (const file of files.filter(name => /\.md$/i.test(name))) {
    const markdown = readFileSync(join(PROJECT_ROOT, file), 'utf8');
    const check = (href: string): void => {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return;
      const path = decodeHTML(href).split(/[?#]/, 1)[0];
      if (!path) return;
      const target = posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(path)));
      if (!targets.has(target.replace(/\/$/, ''))) broken.push(`${file} → ${href}`);
    };
    marked.walkTokens(marked.lexer(markdown), token => {
      if (token.type === 'link' || token.type === 'image') check(token.href);
      if (token.type === 'html') {
        for (const match of token.raw.matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
          check(match[1] ?? match[2] ?? '');
        }
      }
    });
  }
  return broken;
}

describe('Pack Contents Policy - Unit Tests', () => {
  it('expose des constantes et règles par défaut cohérentes', () => {
    expect(DEFAULT_ALLOWED_PREFIXES).toContain('dist');
    expect(DEFAULT_ALLOWED_PREFIXES).toContain('package.json');
    expect(FORBIDDEN_PATTERNS.map.test('test.js.map')).toBe(true);
    expect(FORBIDDEN_PATTERNS.env.test('.env.local')).toBe(true);
    expect(FORBIDDEN_PERSONAL_DIGESTS.length).toBeGreaterThan(0);
  });

  it('accepte une liste nominale de fichiers autorisés', () => {
    const nominalFiles = [
      'package.json',
      'README.md',
      'LICENSE',
      'codebuddy-runtime.json',
      'examples/claude_desktop_config.json',
      'examples/README.md',
      'dist/index.js',
      'dist/index.d.ts',
      'dist/plugin-sdk/index.js',
      'dist/plugin-sdk/index.d.ts',
      'dist/shared/engine-types.js',
      'dist/shared/engine-types.d.ts',
    ];

    const result = auditPackContents(nominalFiles);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('détecte et interdit les fichiers de source map (*.map)', () => {
    const files = ['package.json', 'dist/index.js', 'dist/index.js.map', 'dist/bundle.map'];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual(
      expect.arrayContaining([
        { file: 'dist/index.js.map', rule: 'forbidden-extension: *.map' },
        { file: 'dist/bundle.map', rule: 'forbidden-extension: *.map' },
      ])
    );
  });

  it('détecte et interdit les fichiers d’environnement (.env*)', () => {
    const files = ['package.json', '.env', '.env.local', 'dist/.env.production'];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((v) => v.file === '.env' && v.rule === 'forbidden-pattern: .env*')
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === '.env.local' && v.rule === 'forbidden-pattern: .env*'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/.env.production' && v.rule === 'forbidden-pattern: .env*'
      )
    ).toBe(true);
  });

  it('interdit les tests historiques compilés sous dist (*.test.js, *.spec.d.ts)', () => {
    const files = [
      'package.json',
      'dist/memory/memory-reviver.test.js',
      'dist/memory/memory-reviver.test.d.ts',
      'dist/agent/foo.spec.js',
      'dist/agent/specialized/tester-agent.js',
      'dist/testing/index.js',
    ];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);
    expect(result.violations.filter((v) => v.rule === 'forbidden-file: compiled test')).toEqual([
      { file: 'dist/memory/memory-reviver.test.js', rule: 'forbidden-file: compiled test' },
      { file: 'dist/memory/memory-reviver.test.d.ts', rule: 'forbidden-file: compiled test' },
      { file: 'dist/agent/foo.spec.js', rule: 'forbidden-file: compiled test' },
    ]);
  });

  it('détecte et interdit les répertoires sources et sensibles (src/, tests/, scripts/, etc.)', () => {
    const files = [
      'src/index.ts',
      'tests/security/secret.test.ts',
      'cowork/App.tsx',
      '.github/workflows/ci.yml',
      '_qa/report.html',
      'scripts/build.sh',
      '.codebuddy/history.json',
    ];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);

    expect(
      result.violations.some(
        (v) => v.file === 'src/index.ts' && v.rule === 'forbidden-directory: src/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) =>
          v.file === 'tests/security/secret.test.ts' && v.rule === 'forbidden-directory: tests/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'cowork/App.tsx' && v.rule === 'forbidden-directory: cowork/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === '.github/workflows/ci.yml' && v.rule === 'forbidden-directory: .github/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === '_qa/report.html' && v.rule === 'forbidden-directory: _qa/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'scripts/build.sh' && v.rule === 'forbidden-directory: scripts/'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === '.codebuddy/history.json' && v.rule === 'forbidden-directory: .codebuddy/'
      )
    ).toBe(true);
  });

  it('détecte et interdit les clés privées, certificats, bases et journaux (*.pem, *.key, *.p12, id_rsa*, *.sqlite, *.jsonl)', () => {
    const files = [
      'dist/server.pem',
      'dist/private.key',
      'dist/cert.p12',
      'id_rsa',
      'id_rsa.pub',
      'dist/data.sqlite',
      'dist/events.jsonl',
    ];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/server.pem' && v.rule === 'forbidden-extension: *.pem'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/private.key' && v.rule === 'forbidden-extension: *.key'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/cert.p12' && v.rule === 'forbidden-extension: *.p12'
      )
    ).toBe(true);
    expect(
      result.violations.some((v) => v.file === 'id_rsa' && v.rule === 'forbidden-pattern: id_rsa*')
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'id_rsa.pub' && v.rule === 'forbidden-pattern: id_rsa*'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/data.sqlite' && v.rule === 'forbidden-extension: *.sqlite'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'dist/events.jsonl' && v.rule === 'forbidden-extension: *.jsonl'
      )
    ).toBe(true);
  });

  it('détecte et interdit les motifs de données personnelles dans les chemins', () => {
    // Témoins fictifs : les termes réels ne sont portés qu'en empreinte.
    const temoins = ['organisme-exemple', 'machine-temoin', '100.99.'];
    const files = ['dist/organisme-exemple.js', 'dist/machine-temoin.js', 'dist/100.99.1.js'];
    const result = auditPackContents(files, { personalPatterns: temoins, personalDigests: [] });
    expect(result.ok).toBe(false);
    expect(result.violations.length).toBeGreaterThanOrEqual(3);
    expect(result.violations.every((v) => v.rule.startsWith('forbidden-personal-pattern:'))).toBe(true);
    expect(auditPackContents(['dist/index.js'], { personalPatterns: temoins }).ok).toBe(true);
  });

  it('attrape par empreinte une phrase témoin sans la porter en clair', () => {
    const mots = ['prestataire', 'de', 'l', 'organisme-exemple'];
    const normalisee = mots.join(' ').replace(/[-_]/g, ' ');
    const empreinte = {
      label: 'empreinte-temoin',
      length: normalisee.length,
      sha256: createHash('sha256').update(normalisee, 'utf8').digest('hex'),
    };
    const attrapes = [
      `dist/${mots.join(' ')}.js`,
      `dist/${mots.join('-')}.js`,
      `dist/${mots.join('_')}.js`,
      `dist/${mots.join(' ').toUpperCase()}.md`,
      `dist/notes/xx${mots.join('-')}yy/a.js`,
      `dist\\${mots.join('_')}\\b.js`,
    ];
    for (const fichier of attrapes) {
      const result = auditPackContents([fichier], { personalDigests: [empreinte] });
      expect(result.violations, fichier).toEqual([
        { file: fichier, rule: 'forbidden-personal-pattern: <empreinte-temoin>' },
      ]);
    }
    for (const fichier of [
      `dist/${mots.slice(0, 3).join('-')}-organisme.js`,
      `dist/${mots.join('--')}.js`,
      'dist/prestataire.js',
    ]) {
      expect(auditPackContents([fichier], { personalDigests: [empreinte] }).ok, fichier).toBe(true);
    }
  });

  it('ne porte aucun terme privé en clair, seulement des empreintes', () => {
    expect(FORBIDDEN_PERSONAL_PATTERNS).toEqual([]);
    expect(FORBIDDEN_PERSONAL_DIGESTS.length).toBeGreaterThan(0);
    for (const empreinte of FORBIDDEN_PERSONAL_DIGESTS) {
      expect(empreinte.label).toMatch(/^empreinte-[a-z-]+(?:-\d+)?$/);
      expect(empreinte.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(empreinte.length).toBeGreaterThanOrEqual(7);
    }
    // Les chemins nominaux du paquet ne déclenchent aucune empreinte intégrée.
    expect(auditPackContents(['dist/index.js', 'package.json', 'README.md']).ok).toBe(true);
  });

  it('refuse tous les fichiers internes sous docs/preuves', () => {
    const result = auditPackContents([
      'docs/catalog/inventory.json',
      'docs/preuves/catalogue-status-2026-09-26.json',
      'docs/preuves/catalogue-status-2026-09-26.log',
      'docs/preuves/p2-brut/transcription-complete.log',
      'docs/preuves/p1.md',
    ]);
    expect(result.violations.map((v) => v.file).sort()).toEqual([
      'docs/preuves/catalogue-status-2026-09-26.json',
      'docs/preuves/catalogue-status-2026-09-26.log',
      'docs/preuves/p1.md',
      'docs/preuves/p2-brut/transcription-complete.log',
    ]);
  });

  it('rejette tout fichier hors préfixes autorisés', () => {
    const files = ['package.json', 'secret-directory/payload.js', 'random_config.json'];
    const result = auditPackContents(files);
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (v) => v.file === 'secret-directory/payload.js' && v.rule === 'unauthorized-prefix'
      )
    ).toBe(true);
    expect(
      result.violations.some(
        (v) => v.file === 'random_config.json' && v.rule === 'unauthorized-prefix'
      )
    ).toBe(true);
  });

  it('embarque seulement le runtime Python Reachy, sans élargir les sources autorisées', () => {
    for (const file of [
      'scripts/reachy/run.py', 'scripts/reachy/pc_robot.py', 'scripts/reachy/s2s_local.py',
      'scripts/reachy/tools/code_buddy.py', 'vendor/reachy-conversation/LICENSE',
      'vendor/reachy-conversation/src/reachy_mini_conversation_app/tools/core_tools.py',
      'vendor/reachy-conversation/profiles/default/profile.md',
    ]) expect(auditPackContents([file]).ok, file).toBe(true);
    for (const file of [
      'scripts/reachy/secret.py', 'scripts/reachy/tools/secret.py',
      'vendor/reachy-conversation/.env', 'vendor/reachy-conversation/tests/test.py',
      'vendor/reachy-conversation/src/private.py',
      'vendor/reachy-conversation/src/reachy_mini_conversation_app/.env.py',
      'vendor/reachy-conversation/src/reachy_mini_conversation_app/__pycache__/main.pyc',
      'vendor/reachy-conversation/src/reachy_mini_conversation_app/../../secret.py',
      'vendor/reachy-conversation/src/reachy_mini_conversation_app/tests/secret.py',
      'src/reachy.py',
    ]) expect(auditPackContents([file]).ok, file).toBe(false);
  });
});

describe('Pack Contents Policy - Intégration réelle npm pack & .npmignore', () => {
  it('la vraie liste npm pack du dépôt actuel respecte la politique sans aucune violation', () => {
    const packJsonOutput = npmPackDryRun(PROJECT_ROOT);

    const packData = JSON.parse(packJsonOutput);
    expect(Array.isArray(packData)).toBe(true);
    expect(packData.length).toBeGreaterThan(0);

    const packedFiles: string[] = packData[0].files.map((f: { path: string }) => f.path);
    expect(packedFiles.length).toBeGreaterThan(0);
    expect(packedFiles).toContain('CHANGELOG.md');
    expect(packedFiles).toContain('fix-pty-helper.cjs');
    expect(packedFiles).toContain('LICENSE');
    expect(packedFiles).toContain('NOTICE');
    expect(packedFiles).toContain('THIRD_PARTY_NOTICES.md');
    expect(packedFiles).toContain('docs/environment-variables.md');
    expect(packedFiles).toContain('dist/sandbox/protected-create-broker.py');
    expect(packedFiles).toContain('codebuddy-runtime.json');

    const pkgJson = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as {
      bin?: Record<string, string>;
    };
    for (const binTarget of Object.values(pkgJson.bin ?? {})) {
      expect(packedFiles).toContain(binTarget.replace(/^\.\//, ''));
    }
    expect(brokenPackagedDocLinks(packedFiles)).toEqual([]);

    const audit = auditPackContents(packedFiles);
    expect(audit.violations).toEqual([]);
    expect(audit.ok).toBe(true);
  }, NPM_PACK_TEST_TIMEOUT_MS);

  it('prouve que .npmignore exclut bien les .map et que leur présence fait échouer l’audit', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cb-npmignore-test-'));
    try {
      const realNpmIgnore = readFileSync(join(PROJECT_ROOT, '.npmignore'), 'utf8');

      // 1. Cas conforme : .npmignore avec **/*.js.map
      writeFileSync(
        join(tmpDir, 'package.json'),
        JSON.stringify({
          name: 'test-pack-npmignore',
          version: '1.0.0',
        })
      );
      writeFileSync(join(tmpDir, '.npmignore'), realNpmIgnore);

      mkdirSync(join(tmpDir, 'dist'), { recursive: true });
      writeFileSync(join(tmpDir, 'dist', 'index.js'), 'export const hello = "world";');
      writeFileSync(join(tmpDir, 'dist', 'index.js.map'), '{"version":3,"sources":["index.ts"]}');

      const outWithIgnore = npmPackDryRun(tmpDir);
      const packedWithIgnore: string[] = JSON.parse(outWithIgnore)[0].files.map(
        (f: { path: string }) => f.path
      );

      expect(packedWithIgnore).toContain('dist/index.js');
      expect(packedWithIgnore).not.toContain('dist/index.js.map');

      const auditWithIgnore = auditPackContents(packedWithIgnore);
      expect(auditWithIgnore.ok).toBe(true);
      expect(auditWithIgnore.violations).toEqual([]);

      // 2. Cas non-conforme : suppression de **/*.js.map dans .npmignore
      const modifiedNpmIgnore = realNpmIgnore.replace('**/*.js.map', '# removed map ignore');
      writeFileSync(join(tmpDir, '.npmignore'), modifiedNpmIgnore);

      const outWithoutIgnore = npmPackDryRun(tmpDir);
      const packedWithoutIgnore: string[] = JSON.parse(outWithoutIgnore)[0].files.map(
        (f: { path: string }) => f.path
      );

      expect(packedWithoutIgnore).toContain('dist/index.js.map');

      const auditWithoutIgnore = auditPackContents(packedWithoutIgnore);
      expect(auditWithoutIgnore.ok).toBe(false);
      expect(auditWithoutIgnore.violations).toEqual(
        expect.arrayContaining([{ file: 'dist/index.js.map', rule: 'forbidden-extension: *.map' }])
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, NPM_PACK_TEST_TIMEOUT_MS);
});
