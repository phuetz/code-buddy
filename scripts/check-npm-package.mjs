#!/usr/bin/env node
/**
 * check-npm-package.mjs — Garde du paquet npm.
 *
 * Vérifie ce que `npm pack` inclurait réellement dans le tarball publié et
 * ÉCHOUE (code de sortie ≠ 0) sur toute violation des règles suivantes :
 *
 *   - carte des sources (`*.map`) ;
 *   - fichier d'environnement (`.env`, `.env.*`) ;
 *   - clé / jeton / secret détecté dans le CONTENU (motifs de
 *     `src/security/secret-patterns.ts`, source unique de vérité) ;
 *   - fichier privé (`*.private.json`, `auth.json`) ;
 *   - chemin personnel (`/home/<nom>`, `/data/<nom>`, `/Users/<nom>`,
 *     `C:\Users\<nom>`) dans un NOM DE FICHIER ou dans le CONTENU ;
 *   - fichier de test / QA (`_qa/`).
 *
 * Le message nomme toujours le fichier fautif et la règle, JAMAIS la valeur
 * d'un secret (le secret reste masqué).
 *
 * Le script n'écrit aucun fichier : il lance `npm pack --dry-run --json
 * --ignore-scripts`. `--ignore-scripts` est indispensable pour éviter la
 * récursion lorsque la garde est branchée dans `prepack` (qui lance déjà le
 * build) : sans lui, `npm pack` relancerait `prepack`, qui relancerait la garde.
 *
 * Usage :
 *   node scripts/check-npm-package.mjs [--cwd <dir>] [--json] [--quiet]
 */

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { z } from 'zod';
import publicData from '../src/config/data/packaging/public-package-data.json' with { type: 'json' };
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyRuntimeManifest } from './write-runtime-manifest.mjs';

const require = createRequire(import.meta.url);
const { CODE_BUDDY_PACKAGE_NAME, normalizePackageBins } = require('./runtime-manifest-utils.cjs');

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/**
 * Chemin personnel : le segment de nom d'utilisateur doit commencer par un
 * caractère alphanumérique. Cela évite de flaguer des chemins techniques
 * légitimes comme `/home/.codebuddy` (segment commençant par un point) ou
 * `/home/$USER` (non résolu). `/home` et `C:\Users` sont insensibles à la casse ;
 * `/Users` (macOS) reste sensible à la casse, sinon l'URL `/users/me` serait
 * prise pour un chemin personnel.
 */
export const PERSONAL_PATH_PATTERNS = [
  { rule: 'forbidden-personal-path: /home/<nom>', pattern: /\/home\/[A-Za-z0-9][A-Za-z0-9._-]*/gi },
  { rule: 'forbidden-personal-path: /data/<nom>', pattern: /\/data\/[A-Za-z0-9][A-Za-z0-9._-]*/gi },
  { rule: 'forbidden-personal-path: /Users/<nom>', pattern: /\/Users\/[A-Za-z0-9][A-Za-z0-9._-]*/g },
  { rule: 'forbidden-personal-path: C:\\Users\\<nom>', pattern: /C:[\\/]+Users[\\/]+[A-Za-z0-9][A-Za-z0-9._-]*/gi },
];

/**
 * Frontière de chemin : le `/` (ou `C:`) ne compte que s'il ouvre un segment
 * absolu. Un `/home` précédé d'une lettre (`prospects/data/items`), d'un
 * antislash (source de regex `\/home`) ou d'un slash (`file:///home/user`)
 * n'est pas un chemin absolu fuité.
 */
const PATH_BOUNDARY = '(?<![\\w.\\-/\\\\])';

/**
 * Règles de chemin personnel appliquées au CONTENU (frontière + normalisation).
 * Séparées de `PERSONAL_PATH_PATTERNS` : un NOM de fichier `docs/home/…` reste
 * refusé sans exiger de frontière.
 */
export const CONTENT_PATH_PATTERNS = [
  { rule: 'forbidden-personal-path: /home/<nom>', pattern: new RegExp(PATH_BOUNDARY + '\\/home\\/[A-Za-z0-9][A-Za-z0-9._-]*', 'gi') },
  { rule: 'forbidden-personal-path: /data/<nom>', pattern: new RegExp(PATH_BOUNDARY + '\\/data\\/[A-Za-z0-9][A-Za-z0-9._-]*', 'gi') },
  { rule: 'forbidden-personal-path: /Users/<nom>', pattern: new RegExp(PATH_BOUNDARY + '\\/Users\\/[A-Za-z0-9][A-Za-z0-9._-]*', 'g') },
  { rule: 'forbidden-personal-path: C:\\Users\\<nom>', pattern: new RegExp(PATH_BOUNDARY + 'C:[\\\\\\/]+Users[\\\\\\/]+[A-Za-z0-9][A-Za-z0-9._-]*', 'gi') },
];

/**
 * Normalise le texte avant la recherche de chemins : `/home/./x` et `/home//x`
 * deviennent `/home/x`, et un double antislash `C:\\Users` devient `C:\Users`.
 */
export function normalizePathText(text) {
  return String(text)
    .replace(/\/(home|data|Users)\/(?:\.\/|\/)+/gi, '/$1/')
    .replace(/\\\\/g, '\\');
}

// Catalogues versionnés livrés par le build. Exception limitée aux noms exacts :
// leur contenu reste soumis à tous les contrôles de chemins et de secrets.
const PUBLIC_MODEL_DATA_FILES = new Set(
  z.array(z.string().regex(/^[a-z][a-z0-9-]*\.json$/)).parse(publicData)
    .map(name => `dist/config/data/${name}`),
);

/**
 * Règles sur le NOM du fichier (chemin relatif normalisé en `/`).
 */
export const FILENAME_RULES = [
  { rule: 'forbidden-extension: *.map', test: (f) => /\.map$/i.test(f) },
  { rule: 'forbidden-pattern: .env*', test: (f) => /(^|\/)[^/]*\.env(?:rc|\.|$)/i.test(f) },
  { rule: 'forbidden-file: *.private.json', test: (f) => /\.private\.json$/i.test(f) },
  { rule: 'forbidden-file: auth.json', test: (f) => /(^|\/)\.?auth\.json$/i.test(f) },
  { rule: 'forbidden-directory: _qa/', test: (f) => /(^|\/)_qa(\/|$)/i.test(f) },
  {
    rule: 'forbidden-personal-path',
    test: (f) => !PUBLIC_MODEL_DATA_FILES.has(f)
      && PERSONAL_PATH_PATTERNS.some((p) => new RegExp(p.pattern.source, p.pattern.flags.replace('g', '')).test(f)),
  },
];

/** Normalise un chemin de paquet (séparateurs `/`, préfixe `./` retiré). */
export function normalizePackPath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Charge les motifs de secrets depuis la source unique de vérité.
 *
 * 1. `dist/security/secret-patterns.js` s'il est compilé (flux de publication) ;
 * 2. sinon, extraction des littéraux RegExp de `src/security/secret-patterns.ts`
 *    (aucun loader TypeScript requis, compatible Node ≥ 18).
 *
 * Lève une erreur si moins de 20 motifs sont trouvés : la garde ne doit jamais
 * « passer » silencieusement faute de motifs.
 *
 * @returns {Array<{type: string, source: string, flags: string}>}
 */
export function loadSecretPatterns(root = REPO_ROOT) {
  const distFile = join(root, 'dist', 'security', 'secret-patterns.js');
  if (existsSync(distFile)) {
    // Import synchrone impossible en ESM : on lit et évalue via un module data URL.
    const js = readFileSync(distFile, 'utf8');
    const mod = evalModule(js);
    if (mod && Array.isArray(mod.SECRET_PATTERNS)) {
      return mod.SECRET_PATTERNS.map((p) => ({ type: p.type, source: p.pattern.source, flags: p.pattern.flags }));
    }
  }

  const tsFile = join(root, 'src', 'security', 'secret-patterns.ts');
  if (!existsSync(tsFile)) {
    throw new Error(
      `Impossible de charger les motifs de secrets : ni ${distFile} ni ${tsFile} n'existent.`,
    );
  }
  const src = readFileSync(tsFile, 'utf8');
  const patterns = extractRegexLiterals(src);
  if (patterns.length < 20) {
    throw new Error(
      `Extraction des motifs de secrets incomplète (${patterns.length} trouvés, ≥ 20 attendus) depuis ${tsFile}.`,
    );
  }
  return patterns;
}

/** Évalue un module CommonJS/ESM simple en mémoire (pour dist/…/secret-patterns.js). */
function evalModule(js) {
  try {
    const module = { exports: {} };
    // eslint-disable-next-line no-new-func
    const fn = new Function('exports', 'module', 'require', js);
    fn(module.exports, module, () => ({}));
    return module.exports;
  } catch {
    return null;
  }
}

/**
 * Extrait les littéraux `/…/flags` suivant `pattern:` d'une source TypeScript.
 * Gère les classes de caractères `[…]` et les échappements.
 */
export function extractRegexLiterals(src) {
  const out = [];
  const anchor = /pattern:\s*\//g;
  let m;
  while ((m = anchor.exec(src)) !== null) {
    let i = m.index + m[0].length; // juste après le `/` ouvrant
    let body = '';
    let inClass = false;
    let closed = false;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '\\') {
        body += c + (src[i + 1] ?? '');
        i++;
        continue;
      }
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      if (c === '/' && !inClass) {
        closed = true;
        break;
      }
      // Un saut de ligne avant fermeture signifie que ce n'était pas un littéral.
      if (c === '\n') break;
      body += c;
    }
    if (!closed) continue;
    const flags = /^[dgimsuvy]*/.exec(src.slice(i + 1))[0];
    // Le type est porté par l'objet juste au-dessus ; on le retrouve par proximité.
    const type = findPrecedingType(src, m.index);
    out.push({ type, source: body, flags });
  }
  return out;
}

/** Retrouve `type: 'xxx'` le plus proche AVANT la position donnée. */
function findPrecedingType(src, index) {
  const before = src.slice(Math.max(0, index - 400), index);
  const matches = [...before.matchAll(/type:\s*'([a-z_]+)'/g)];
  return matches.length ? matches[matches.length - 1][1] : 'unknown';
}

/**
 * Audit d'une liste de fichiers empaquetés.
 *
 * @param {string[]} files chemins relatifs du tarball
 * @param {object} [options]
 * @param {string} [options.cwd] racine pour lire le contenu (défaut : REPO_ROOT)
 * @param {string} [options.patternsRoot] racine des motifs de secrets (défaut : REPO_ROOT)
 * @param {boolean} [options.scanContents] analyser le contenu (défaut : true)
 * @param {Array} [options.secretPatterns] motifs de secrets (défaut : chargés)
 * @param {Array} [options.filenameRules] règles de nom (défaut : FILENAME_RULES)
 * @returns {{ok: boolean, violations: Array<{file: string, rule: string}>}}
 */
export function auditPackageFiles(files, options = {}) {
  const cwd = options.cwd ?? REPO_ROOT;
  const scanContents = options.scanContents !== false;
  const filenameRules = options.filenameRules ?? FILENAME_RULES;
  const secretPatterns =
    options.secretPatterns ?? (scanContents ? loadSecretPatterns(options.patternsRoot ?? REPO_ROOT) : []);
  const violations = [];

  for (const raw of files) {
    const file = normalizePackPath(raw);

    for (const { rule, test } of filenameRules) {
      if (test(file)) violations.push({ file, rule });
    }

    if (scanContents) {
      for (const v of scanFileContents(join(cwd, file), file, secretPatterns)) {
        violations.push(v);
      }
    }
  }

  // Dédoublonne (même fichier + même règle).
  const seen = new Set();
  const unique = violations.filter((v) => {
    const key = `${v.file}\u0000${v.rule}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { ok: unique.length === 0, violations: unique };
}

/**
 * Analyse le contenu d'un fichier. Ne renvoie jamais la valeur d'un secret :
 * uniquement le fichier, la règle et le type.
 */
export function scanFileContents(absPath, relPath, secretPatterns) {
  const violations = [];
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    return violations; // fichier absent du disque (ex. liste simulée) : rien à scanner
  }
  if (!stat.isFile()) return violations;

  let buf;
  try {
    buf = readFileSync(absPath);
  } catch {
    return violations;
  }
  // Aucun rejet binaire ni plafond de taille : un secret caché derrière un octet
  // NUL ou dans un fichier de plus de 5 Mo doit rester détectable.
  const text = normalizePathText(buf.toString('utf8'));

  for (const { rule, pattern } of CONTENT_PATH_PATTERNS) {
    const rx = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    if (rx.test(text)) violations.push({ file: relPath, rule });
  }

  for (const p of secretPatterns) {
    let rx;
    try {
      rx = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g');
    } catch {
      continue; // motif non compilable : ignoré (ne doit pas faire passer la garde)
    }
    let m;
    let found = false;
    while ((m = rx.exec(text)) !== null) {
      if (m[0] === '') {
        rx.lastIndex += 1; // évite une boucle infinie sur un motif vide
        continue;
      }
      const matched = m[0];
      if (matched.includes('${')) continue; // interpolation de modèle, pas un littéral
      if (p.type === 'private_key' && !isRealPemBody(text, m.index + matched.length)) continue;
      found = true;
      break;
    }
    if (found) violations.push({ file: relPath, rule: `forbidden-secret: ${p.type}` });
  }

  return violations;
}

/**
 * Distingue une vraie clé PEM de la SOURCE d'un motif de détection (ex.
 * `/-----BEGIN RSA PRIVATE KEY-----[\s\S]*?…/`). Après l'en-tête `-----`,
 * une vraie clé enchaîne un saut de ligne puis du base64 ; la source, elle,
 * enchaîne un métacaractère de regex (`[`, `(`, `*`…).
 */
function isRealPemBody(text, nextIndex) {
  const next = text[nextIndex];
  if (next === '\n' || next === '\r') return true;
  if (next === '\\' && text[nextIndex + 1] === 'n') return true; // « \n » échappé dans une chaîne
  return /[A-Za-z0-9+/=]/.test(next ?? '');
}

/**
 * Lance `npm pack --dry-run --json --ignore-scripts` et renvoie la liste des
 * fichiers empaquetés. Aucun fichier n'est écrit.
 */
export function collectPackagedFiles(cwd = REPO_ROOT) {
  const onWindows = process.platform === 'win32';
  const command = onWindows ? (process.env.ComSpec || process.env.COMSPEC || 'cmd.exe') : 'npm';
  // cmd receives only this fixed source string; cwd and package data are never interpolated.
  const args = onWindows
    ? ['/d', '/s', '/c', 'npm.cmd pack --dry-run --json --ignore-scripts']
    : ['pack', '--dry-run', '--json', '--ignore-scripts'];
  let out;
  try {
    out = execFileSync(command, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr) : '';
    throw new Error(`\`npm pack --dry-run --json\` a échoué : ${err.message}${stderr ? `\n${stderr}` : ''}`);
  }

  const start = out.indexOf('[');
  if (start < 0) throw new Error('Sortie `npm pack --json` illisible (aucun tableau JSON trouvé).');
  let parsed;
  try {
    parsed = JSON.parse(out.slice(start));
  } catch (err) {
    throw new Error(`Sortie \`npm pack --json\` illisible : ${err.message}`);
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error('Sortie `npm pack --json` sans liste de fichiers.');
  }
  return entry.files.map((f) => normalizePackPath(f.path));
}

/**
 * Vérifie la provenance du paquet empaquetable : présence du manifeste runtime
 * (`codebuddy-runtime.json`), présence des binaires `bin` déclarés dans
 * `package.json`, validité cryptographique (`verifyRuntimeManifest`) et, en
 * mode strict (`strictDistCount`), égalité exacte entre le nombre de fichiers
 * `dist/` empaquetés et `manifest.distDigest.fileCount`.
 *
 * @param {string[]} files chemins relatifs du tarball
 * @param {object} [options]
 * @param {string} [options.cwd] racine du paquet (défaut : REPO_ROOT)
 * @param {boolean} [options.requireManifest] exiger dist/ et codebuddy-runtime.json (défaut : false)
 * @param {boolean} [options.strictDistCount] exiger packagedDistCount === distDigest.fileCount (défaut : false)
 */
export function auditPackageProvenance(files, options = {}) {
  const cwd = options.cwd ?? REPO_ROOT;
  const requireManifest = options.requireManifest === true;
  const strictDistCount = options.strictDistCount === true;
  const normalizedFiles = files.map(normalizePackPath);
  const fileSet = new Set(normalizedFiles);
  const violations = [];

  const packageJsonPath = join(cwd, 'package.json');
  let packageJson = null;
  if (existsSync(packageJsonPath)) {
    try {
      packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    } catch (err) {
      violations.push({
        file: 'package.json',
        rule: `invalid-package-json: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  } else if (requireManifest) {
    violations.push({ file: 'package.json', rule: 'missing-package-json' });
  }

  const packageName = typeof packageJson?.name === 'string' ? packageJson.name.trim() : null;
  const packageVersion = typeof packageJson?.version === 'string' ? packageJson.version.trim() : null;
  const bins = packageJson ? normalizePackageBins(packageJson) : {};
  const packagedDistFiles = normalizedFiles.filter(
    (f) => f.startsWith('dist/') && !f.endsWith('.js.map') && f !== 'dist/package.json',
  );
  const hasDist = packagedDistFiles.length > 0;
  const hasManifest = fileSet.has('codebuddy-runtime.json');
  const shouldVerifyManifest = requireManifest || hasDist || hasManifest;

  const summary = {
    packageName,
    packageVersion,
    sourceRevision: null,
    sourceDirty: null,
    distDigest: null,
    distFileCount: null,
    packagedDistFileCount: packagedDistFiles.length,
    bins: {},
  };

  if (shouldVerifyManifest) {
    if (packageName && !CODE_BUDDY_PACKAGE_NAME.test(packageName)) {
      violations.push({ file: 'package.json', rule: `unexpected-package-name: ${packageName}` });
    }
    if (!packageVersion) {
      violations.push({ file: 'package.json', rule: 'missing-package-version' });
    }
    if (!hasDist) {
      violations.push({ file: 'dist', rule: 'missing-compiled-dist' });
    }
    for (const [binName, binPath] of Object.entries(bins)) {
      if (!fileSet.has(binPath)) {
        violations.push({ file: binPath, rule: `missing-package-bin: ${binName}` });
      }
    }
    if (!hasManifest) {
      violations.push({ file: 'codebuddy-runtime.json', rule: 'missing-runtime-manifest' });
    } else {
      try {
        const { manifest } = verifyRuntimeManifest(cwd);
        summary.sourceRevision = manifest.sourceRevision ?? null;
        summary.sourceDirty = manifest.sourceDirty ?? null;
        summary.distDigest = manifest.distDigest?.value ?? null;
        summary.distFileCount = manifest.distDigest?.fileCount ?? null;
        summary.bins = manifest.distribution?.bins ?? {};

        if (
          strictDistCount &&
          typeof manifest.distDigest?.fileCount === 'number' &&
          packagedDistFiles.length !== manifest.distDigest.fileCount
        ) {
          violations.push({
            file: 'codebuddy-runtime.json',
            rule: `runtime-manifest-dist-count-mismatch: packaged=${packagedDistFiles.length} attested=${manifest.distDigest.fileCount}`,
          });
        }
      } catch (err) {
        violations.push({
          file: 'codebuddy-runtime.json',
          rule: `invalid-runtime-manifest: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  return { ok: violations.length === 0, violations, summary };
}

/** Point d'entrée. @returns {number} code de sortie. */
export function run(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cwd = args.cwd ? resolve(args.cwd) : REPO_ROOT;

  let files;
  try {
    files = collectPackagedFiles(cwd);
  } catch (err) {
    process.stderr.write(`[check-npm-package] ERREUR : ${err.message}\n`);
    return 2;
  }

  let result;
  let provenance;
  try {
    result = auditPackageFiles(files, { cwd });
    provenance = auditPackageProvenance(files, {
      cwd,
      requireManifest: !args.allowUnbuilt,
      strictDistCount: args.strictProvenance,
    });
  } catch (err) {
    process.stderr.write(`[check-npm-package] ERREUR : ${err.message}\n`);
    return 2;
  }

  const allViolations = [...result.violations, ...provenance.violations];
  const ok = result.ok && provenance.ok;

  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        { ok, fileCount: files.length, violations: allViolations, provenance: provenance.summary },
        null,
        2,
      ) + '\n',
    );
  } else if (!args.quiet || !ok) {
    if (ok) {
      const rev = provenance.summary.sourceRevision
        ? provenance.summary.sourceRevision.slice(0, 10)
        : 'inconnue';
      const digestShort = provenance.summary.distDigest
        ? provenance.summary.distDigest.slice(0, 12)
        : 'absent';
      const binNames = Object.keys(provenance.summary.bins);
      const binText = binNames.length > 0 ? `, binaires ${binNames.join('/')}` : '';
      process.stdout.write(
        `[check-npm-package] OK — ${files.length} fichiers, aucune violation (${provenance.summary.packageName ?? 'paquet'}@${provenance.summary.packageVersion ?? '?'}, révision ${rev}, dist sha256:${digestShort}${binText}).\n`,
      );
    } else {
      process.stderr.write(
        `[check-npm-package] ÉCHEC — ${allViolations.length} violation(s) dans le paquet npm :\n`,
      );
      for (const v of allViolations) {
        process.stderr.write(`  ✗ ${v.file} — ${v.rule}\n`);
      }
      process.stderr.write(
        `[check-npm-package] Les valeurs des secrets ne sont jamais affichées. Corrigez .npmignore / package.json "files" / le manifeste / le contenu, puis relancez.\n`,
      );
    }
  }

  return ok ? 0 : 1;
}

function parseArgs(argv) {
  const args = {
    cwd: null,
    json: false,
    quiet: false,
    strictProvenance: false,
    allowUnbuilt: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd') args.cwd = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a === '--quiet') args.quiet = true;
    else if (a === '--strict-provenance') args.strictProvenance = true;
    else if (a === '--allow-unbuilt') args.allowUnbuilt = true;
  }
  return args;
}

// Exécution directe uniquement (importable par les tests sans effet de bord).
const invokedDirectly =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  process.exit(run());
}
