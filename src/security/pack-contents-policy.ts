/**
 * Pack Contents Security Policy
 *
 * Enforces strict boundaries on files included in the npm package tarball.
 * Ensures no source maps (*.map), environment files (.env*), secrets,
 * tests, internal workspaces, private personal terms, or unlisted files
 * can ever be published to the public npm registry.
 */

import { hash } from 'node:crypto';

export interface PackViolation {
  file: string;
  rule: string;
}

export interface PackAuditResult {
  ok: boolean;
  violations: PackViolation[];
}

export interface PackPolicyOptions {
  allowedEntries?: readonly string[];
  packageJsonFiles?: readonly string[];
  /** Témoins fictifs injectés par les tests ; remplacent la liste intégrée. */
  personalPatterns?: readonly string[];
  /** Empreintes témoins injectées par les tests ; remplacent la liste intégrée. */
  personalDigests?: readonly ForbiddenDigest[];
}

/**
 * Standard allowed prefixes and entries derived from package.json `files` and
 * implicit npm publication metadata.
 */
export const DEFAULT_ALLOWED_PREFIXES: readonly string[] = [
  'dist',
  'codebuddy-runtime.json',
  'examples/claude_desktop_config.json',
  'examples/README.md',
  'README.md',
  'LICENSE',
  'package.json',
  'check-node-version.cjs',
  'fix-pty-helper.cjs',
  'NOTICE',
  'THIRD_PARTY_NOTICES.md',
  'CHANGELOG.md',
  // Built-in system prompts listed by `buddy --list-prompts` (architect, code-reviewer…).
  'prompts',
  // `buddy catalog status` reads this public inventory from the installed package.
  'docs/catalog/inventory.json',
  'docs/catalog/README.md',
  // `self_describe` and `buddy improve` read this feature inventory at run time.
  'docs/feature-map.json',
  'docs/environment-variables.md',
  'docs/voice-reachy.md',
];

// Python is executed from source. Admit only the companion's runtime files;
// vendor caches, tests, environment files and other scripts remain forbidden.
function isReachyRuntimeFile(file: string): boolean {
  return [
    'scripts/reachy/run.py',
    'scripts/reachy/pc_robot.py',
    'scripts/reachy/s2s_local.py',
    'scripts/reachy/tools/code_buddy.py',
    ...['LICENSE', 'NOTICE', 'UPSTREAM.json', 'README.md', 'pyproject.toml', 'uv.lock']
      .map((name) => `vendor/reachy-conversation/${name}`),
  ].includes(file)
    || /^vendor\/reachy-conversation\/src\/(reachy_mini_conversation_app|reachy_talk_data)\/(?:[\w-]+\/)*[\w-]+\.py$/.test(file)
    || /^vendor\/reachy-conversation\/profiles\/(?:[\w-]+\/)*[\w-]+\.md$/.test(file);
}

/**
 * Explicit list of forbidden directory prefixes, patterns, and extensions.
 */
export const FORBIDDEN_DIRECTORIES: readonly string[] = [
  '.codebuddy/',
  'tests/',
  'test/',
  'src/',
  'cowork/',
  '.github/',
  '_qa/',
  'scripts/',
];

export const FORBIDDEN_PATTERNS = {
  map: /\.map$/i,
  env: /(^|\/)\.env/i,
  pem: /\.pem$/i,
  key: /\.key$/i,
  p12: /\.p12$/i,
  idRsa: /(^|\/)id_rsa/i,
  sqlite: /\.(sqlite|sqlite3)$/i,
  jsonl: /\.jsonl$/i,
  compiledTest: /\.(?:test|spec)\.(?:[cm]?js|d\.[cm]?ts)$/i,
} as const;

/**
 * Forbidden personal data and private infrastructure patterns kept in clear.
 * Empty on purpose: every private term is now held as a digest below, because
 * a clear (even split) term would disclose what it protects in a public tree.
 */
export const FORBIDDEN_PERSONAL_PATTERNS: readonly string[] = [];

/**
 * Forbidden phrases kept only as a SHA-256 digest, because the phrase itself
 * would disclose what it protects. `normalized` is the phrase lower-cased with
 * `-` and `_` turned into spaces (the same normalisation as the plain patterns
 * above) and `length` its length in UTF-16 code units. A path matches when any
 * window of that length, in either normalised view of the path, has the digest.
 */
export interface ForbiddenDigest {
  label: string;
  length: number;
  sha256: string;
}

export const FORBIDDEN_PERSONAL_DIGESTS: readonly ForbiddenDigest[] = [
  {
    label: 'empreinte-lien-professionnel',
    length: 22,
    sha256: '4f80cbc65af11cdbf55db0e47f48d929d825a4c91681e422b37c9e68d74465fb',
  },
  {
    label: 'empreinte-situation-1',
    length: 14,
    sha256: 'e4a0ac20b3ff663103b6650d2a8c5b174fd154445511c99c073c20cae7e14cac',
  },
  {
    label: 'empreinte-situation-2',
    length: 11,
    sha256: 'a36a1532f2f4715a5932ca3959c8c8a796ec11c3a8a5f22bedc5176c9b239e19',
  },
  {
    label: 'empreinte-situation-3',
    length: 11,
    sha256: 'bffc518492de70b7ec631361143a4ddb9fdcceb3f5d3126220c9a77b06c53fef',
  },
  {
    label: 'empreinte-situation-4',
    length: 17,
    sha256: '8e118e5ae769ba2d6e0918787ad0d0ba49416eb919412e59055a4c32ccd4ffa7',
  },
  {
    label: 'empreinte-situation-5',
    length: 17,
    sha256: 'a71d7febb0a71e69e1976c4d7fe4f317ec306916d16ad7b85273f3f7278a092b',
  },
  {
    label: 'empreinte-situation-6',
    length: 9,
    sha256: '7aa487ff3257264784019f80479dfa2121c2924d8200f61278c4a5c034c8e552',
  },
  {
    label: 'empreinte-situation-7',
    length: 18,
    sha256: '08dc5747f22b9d9e144325eccdd06d90390faad5815b6f4e7c6cab99fa807112',
  },
  {
    label: 'empreinte-infrastructure-1',
    length: 7,
    sha256: '567d0883b283adb05fcccd4f2ee97feba25e6c24333e1737f8a43ceaee00a03b',
  },
  {
    label: 'empreinte-infrastructure-2',
    length: 8,
    sha256: '5e90f7d53f9d8cc6625ad8f16abc031cff09d776c74ff68dc6907ad680fafd49',
  },
];

type DigestIndex = Map<number, Map<string, ForbiddenDigest[]>>;

/** Groups digests by window length so each window is hashed once. */
function indexDigests(digests: readonly ForbiddenDigest[]): DigestIndex {
  const index: DigestIndex = new Map();
  for (const digest of digests) {
    let bySha = index.get(digest.length);
    if (!bySha) {
      bySha = new Map();
      index.set(digest.length, bySha);
    }
    bySha.set(digest.sha256, [...(bySha.get(digest.sha256) ?? []), digest]);
  }
  return index;
}

const NO_DIGEST: readonly ForbiddenDigest[] = [];

/**
 * Digests whose phrase occurs in any of the views (same window rule as before).
 * `cache` is shared across the files of one audit: packed paths repeat most of
 * their windows (`dist/`, directory names), so each distinct window is hashed once.
 */
function matchedDigests(
  views: readonly string[],
  index: DigestIndex,
  cache: Map<string, readonly ForbiddenDigest[]>,
): Set<ForbiddenDigest> {
  const found = new Set<ForbiddenDigest>();
  for (const [length, bySha] of index) {
    for (const view of views) {
      for (let start = 0; start + length <= view.length; start++) {
        const window = view.slice(start, start + length);
        let hits = cache.get(window);
        if (!hits) {
          hits = bySha.get(hash('sha256', window, 'hex')) ?? NO_DIGEST;
          cache.set(window, hits);
        }
        for (const digest of hits) found.add(digest);
      }
    }
  }
  return found;
}

/**
 * Pure audit function checking whether a given list of packaged files
 * strictly adheres to npm pack security policy rules.
 */
export function auditPackContents(
  files: readonly string[],
  options: PackPolicyOptions = {},
): PackAuditResult {
  const violations: PackViolation[] = [];
  const allowedEntries = options.allowedEntries ?? options.packageJsonFiles ?? DEFAULT_ALLOWED_PREFIXES;
  const digests = options.personalDigests ?? FORBIDDEN_PERSONAL_DIGESTS;
  const digestIndex = indexDigests(digests);
  const digestCache = new Map<string, readonly ForbiddenDigest[]>();

  for (const rawFile of files) {
    const file = rawFile.replace(/\\/g, '/').replace(/^\.\//, '');
    const normalizedLower = file.toLowerCase();
    const normalizedSpaced = normalizedLower.replace(/[-_]/g, ' ');

    // 1. Personal patterns check (Rule c)
    for (const pattern of options.personalPatterns ?? FORBIDDEN_PERSONAL_PATTERNS) {
      const lowerPattern = pattern.toLowerCase();
      const spacedPattern = lowerPattern.replace(/[-_]/g, ' ');
      if (
        normalizedLower.includes(lowerPattern) ||
        normalizedSpaced.includes(spacedPattern)
      ) {
        violations.push({
          file: rawFile,
          rule: `forbidden-personal-pattern: ${pattern}`,
        });
      }
    }

    const matched = matchedDigests([normalizedLower, normalizedSpaced], digestIndex, digestCache);
    for (const digest of digests) {
      if (matched.has(digest)) {
        violations.push({
          file: rawFile,
          rule: `forbidden-personal-pattern: <${digest.label}>`,
        });
      }
    }

    // 2. Forbidden patterns and extensions (Rule b)
    if (FORBIDDEN_PATTERNS.map.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.map' });
    }
    if (FORBIDDEN_PATTERNS.env.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-pattern: .env*' });
    }
    if (FORBIDDEN_PATTERNS.pem.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.pem' });
    }
    if (FORBIDDEN_PATTERNS.key.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.key' });
    }
    if (FORBIDDEN_PATTERNS.p12.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.p12' });
    }
    if (FORBIDDEN_PATTERNS.idRsa.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-pattern: id_rsa*' });
    }
    if (FORBIDDEN_PATTERNS.sqlite.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.sqlite' });
    }
    if (FORBIDDEN_PATTERNS.jsonl.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-extension: *.jsonl' });
    }
    if (FORBIDDEN_PATTERNS.compiledTest.test(file)) {
      violations.push({ file: rawFile, rule: 'forbidden-file: compiled test' });
    }

    // Forbidden directories
    for (const dir of FORBIDDEN_DIRECTORIES) {
      if ((dir === 'src/' || dir === 'scripts/') && isReachyRuntimeFile(file)) continue;
      const cleanDir = dir.replace(/\/$/, '');
      if (file === cleanDir || file.startsWith(cleanDir + '/') || file.includes('/' + cleanDir + '/')) {
        violations.push({ file: rawFile, rule: `forbidden-directory: ${dir}` });
      }
    }

    // Internal fleet evidence never ships in the npm package.
    if (file.startsWith('docs/preuves/')) {
      violations.push({ file: rawFile, rule: 'forbidden-proof-file: internal release evidence' });
      continue;
    }

    // 3. Allowed prefixes check (Rule a)
    const isAllowed = isReachyRuntimeFile(file) || allowedEntries.some((allowed) => {
      const cleanAllowed = allowed.replace(/\/$/, '');
      if (file === cleanAllowed) return true;
      if (file.startsWith(cleanAllowed + '/')) return true;
      // Implicit root files handling
      if (/^(README|LICENSE|LICENCE|NOTICE|CHANGELOG)(\..+)?$/i.test(file)) return true;
      return false;
    });

    if (!isAllowed) {
      violations.push({ file: rawFile, rule: 'unauthorized-prefix' });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
