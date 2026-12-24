/**
 * Secret-file guard — the deny list that wins over every allow list.
 *
 * Code Buddy's own home directories (`~/.codebuddy`, `~/.grok`, …) are
 * whitelisted for the agent's file tools so that it can read its settings,
 * skills and sessions. Those same directories hold credentials: the ChatGPT
 * OAuth session (`codex-auth.json`), provider logins (`xai-auth.json`,
 * `gemini-auth.json`, `nous_auth.json`), MCP OAuth tokens (`mcp-tokens.json`),
 * paired-device records (`devices.json`), operator env files (`server.env`,
 * `media.env`, …) and private keys (`skill-signing/key.pem`,
 * `companion/migration.key`, `life/meals.key`). A prompt-injected document
 * could otherwise ask the agent to read one of them and echo it back.
 *
 * This module is the single source of truth for "is this path a secret?".
 * It is consulted by workspace isolation (view_file, str_replace, create,
 * multi_edit, apply_patch — through the VFS), by the search tools, by the
 * peer tool bridge and by the bash validator. It is deliberately NOT a
 * substring scan: every decision is taken on the resolved path, and on its
 * symlink-resolved form when the file (or one of its parents) exists.
 *
 * What is NOT a secret (and stays readable): settings.json, mcp.json,
 * provider-health.json, memory files, skills, tokenizer.json, keybindings.json,
 * authored-tools.json, trusted-keys.json (public keys), `.env.example`.
 *
 * Explicit human opt-in: `CODEBUDDY_ALLOW_SECRET_FILE_READ=true` in the
 * environment of the Code Buddy process (the model cannot set it — a bash
 * child cannot change its parent's environment).
 */

import * as fs from 'fs';
import { z } from 'zod';
import defaults from '../config/data/secret-file-policy.json' with { type: 'json' };
import * as os from 'os';
import path from 'path';
import dotenv from 'dotenv';
import { isPathInside, isSamePath, pathForPlatform } from './path-comparison.js';
import { canonicalViaExistingAncestor } from './protected-project-paths.js';
import { operatorOnlyEnvValue } from './operator-env-snapshot.js';
import { getConfiguredCodeBuddyHome } from '../utils/codebuddy-home.js';

export type SecretFileAccess = 'read' | 'write';

export interface SecretFileVerdict {
  secret: boolean;
  /** Absolute path that matched (lexical or symlink-resolved). */
  matchedPath?: string;
  reason?: string;
}

/**
 * Home-relative directories that hold credentials of Code Buddy or of a
 * sibling CLI. Inside them the credential name rules are broad (any
 * `*auth*.json`, `*token*`, `*.pem`, …).
 */
const HOME_CREDENTIAL_ROOTS: readonly string[] = [
  '.codebuddy',
  '.grok',
  '.codex',
  '.claude',
  '.gemini',
  '.config',
];

/**
 * Stores that Code Buddy keeps at the root of an explicit `CODEBUDDY_HOME`.
 * The profile directory as a whole is never a credential root: it may be the
 * HOME above the projects, or a project itself. Only these entries are private
 * there, with the same rules as below `~/.codebuddy`.
 */
const PROFILE_SESSION_DIRS: readonly string[] = ['sessions', 'peer-sessions'];
const PROFILE_CREDENTIAL_DIRS: readonly string[] = ['fleet', 'ruche', '.codebuddy/tls'];
const PROFILE_CREDENTIAL_FILES: readonly string[] = [
  'codebuddy.db',
  'codebuddy.db-wal',
  'codebuddy.db-shm',
  'codebuddy.db-journal',
  'codex-auth.json',
  'xai-auth.json',
  'gemini-auth.json',
  'nous_auth.json',
  'mcp-tokens.json',
  'vision.env',
  'lisa.env',
];

/** Historical isolation denials, also required for tools that bypass the VFS. */
const HOME_PRIVATE_ROOTS: readonly string[] = ['.ssh', '.gnupg', '.aws', '.kube'];
const HOME_PRIVATE_FILES: readonly string[] = ['.docker/config.json', '.config/gcloud/credentials.db'];

/**
 * Exact basenames that are secrets wherever they live (workspace included).
 * Patterns (`.env*`, keys, `id_*`) stay in `isUniversalSecretBasename`.
 * `.env.example` / `.sample` / `.template` / `.dist` / `.defaults` are
 * committed templates and are not in this list.
 */
export const UNIVERSAL_SECRET_EXACT_BASENAMES = [
  'codex-auth.json',
  'xai-auth.json',
  'gemini-auth.json',
  'nous_auth.json',
  'mcp-tokens.json',
  'auth-profiles.json',
  'auth.json',
  'logins.json',
  'secret.yaml',
  'secrets.yml',
  '.credentials.json',
  'credentials.enc',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
] as const;

// Only an exact, lowercase template basename can be exempted by the bundled policy.
const policy = z.object({
  envTemplates: z.array(z.string().regex(/^\.env\.[a-z]+$/)),
  toolsWithoutCommandExecution: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)),
}).strict().parse(defaults);
const templateNames = new Set(policy.envTemplates);
export const toolsWithoutCommandExecution: ReadonlySet<string> = new Set(policy.toolsWithoutCommandExecution);

const UNIVERSAL_SECRET_EXACT = new Set<string>(UNIVERSAL_SECRET_EXACT_BASENAMES);

/**
 * Basenames that are secrets wherever they live (workspace included).
 * `.env.example` / `.sample` / `.template` / `.dist` / `.defaults` are
 * committed templates and stay readable.
 */
function isUniversalSecretBasename(base: string): boolean {
  const lower = base.toLowerCase();
  if (lower === '.env') return true;
  if (lower.startsWith('.env.')) {
    return !templateNames.has(lower);
  }
  if (lower.endsWith('.env')) return true;
  if (/^(secrets?|credentials?|tokens?|passwords?)\.(csv|tsv|json|db|sqlite|sqlite3)$/.test(lower)) return true;
  if (UNIVERSAL_SECRET_EXACT.has(lower)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(lower)) return true;
  if (/\.(key|p12|pfx|keystore|jks)$/.test(lower)) return true;
  return false;
}

/**
 * Broader rules applied only inside a home credential root: anything named
 * like an auth/token/credential/secret store, env files, key material and the
 * paired-device registry.
 */
function isCredentialRootSecretBasename(base: string): boolean {
  const lower = base.toLowerCase();
  if (isUniversalSecretBasename(lower)) return true;
  if (/(^|[-_.])(auth|oauth|credentials?|tokens?|secrets?|passwords?|login-pending)([-_.]|$)/.test(lower)) {
    return true;
  }
  if (/\.(pem|ppk)$/.test(lower)) return true;
  if (lower === 'devices.json' || lower === 'hosts.yml' || lower === 'credentials.db' || /\.(db|sqlite|sqlite3)$/.test(lower)) return true;
  // Code Buddy's own private keys: the session encryption key, the Web Push
  // VAPID key pair and the fleet-rooms member secret key.
  if (/[-_.]key$/.test(lower) || lower === 'vapid.json' || lower === 'rooms-identity.json') return true;
  return false;
}

export interface SecretPathContext {
  /** Allows platform path rules to be tested on another host. */
  platform?: NodeJS.Platform;
}

type PathOps = ReturnType<typeof pathForPlatform>;

export function getHomeDirectories(platform: NodeJS.Platform = process.platform): string[] {
  const paths = pathForPlatform(platform);
  // Windows shells may use HOME while Node uses USERPROFILE. Both locations can
  // hold credentials. HOME also supplies a POSIX home when simulating darwin
  // or linux on Windows, where os.homedir() is a Windows path.
  const candidates = [os.homedir(), process.env.HOME, ...(platform === 'win32' ? [process.env.USERPROFILE] : [])];
  return Array.from(new Set(candidates
    .filter((candidate): candidate is string => !!candidate && paths.isAbsolute(candidate))
    .map((candidate) => paths.resolve(candidate))));
}

interface CredentialRoots {
  /** Directories and files that agent tools must not enter or archive. */
  all: string[];
  sessions: readonly string[];
  /** Private files of an explicit profile, matched exactly. */
  files: readonly string[];
}

function getCredentialRoots(context: SecretPathContext = {}): CredentialRoots {
  const platform = context.platform ?? process.platform;
  const paths = pathForPlatform(platform);
  const roots = new Set<string>();
  const sessions = new Set<string>();
  const files = new Set<string>();
  const homes = getHomeDirectories(platform);
  const profiles = homes.map(home => paths.join(home, '.codebuddy'));
  const configured = getConfiguredCodeBuddyHome();
  const profile = configured ? paths.resolve(configured) : undefined;
  if (profile) profiles.push(profile);

  const addAliases = (target: Set<string>, lexical: string): void => {
    target.add(lexical);
    const canonical = canonicalize(lexical, paths, platform);
    if (canonical) target.add(canonical);
  };
  for (const home of homes) {
    for (const rel of [...HOME_CREDENTIAL_ROOTS, ...HOME_PRIVATE_ROOTS]) {
      addAliases(roots, paths.join(home, rel));
    }
  }
  if (profile) {
    for (const rel of PROFILE_CREDENTIAL_DIRS) addAliases(roots, paths.join(profile, ...rel.split('/')));
    for (const rel of PROFILE_CREDENTIAL_FILES) addAliases(files, paths.join(profile, rel));
  }
  for (const store of new Set(profiles)) {
    for (const rel of PROFILE_SESSION_DIRS) addAliases(sessions, paths.join(store, rel));
  }
  return { all: [...new Set([...roots, ...sessions, ...files])], sessions: [...sessions], files: [...files] };
}

/** Lexical and canonical forms of the credential roots, private session roots and profile files. */
export function getHomeCredentialRoots(context: SecretPathContext = {}): string[] {
  return getCredentialRoots(context).all;
}

/** realpath through the nearest existing ancestor (null when nothing resolves). */
function canonicalize(p: string, paths: PathOps, platform: NodeJS.Platform): string | null {
  // A simulated platform has no matching filesystem; lexical checks still run.
  if (platform !== process.platform) return null;
  // Native platform: the shared resolver follows dangling symlinks too (audit 2026-10-21, n° 14).
  if (paths === pathForPlatform(process.platform)) return canonicalViaExistingAncestor(p);
  let ancestor = p;
  while (!fs.existsSync(ancestor)) {
    const parent = paths.dirname(ancestor);
    if (parent === ancestor) return null;
    ancestor = parent;
  }
  try {
    const real = fs.realpathSync(ancestor);
    const suffix = paths.relative(ancestor, p);
    return suffix ? paths.resolve(real, suffix) : real;
  } catch {
    return null;
  }
}

function classify(
  absPath: string, roots: CredentialRoots, platform: NodeJS.Platform,
  privateRoots?: ReadonlyMap<string, string>,
): string | null {
  const paths = pathForPlatform(platform);
  const base = paths.basename(absPath);
  if (platform !== 'win32' &&
    (isSamePath(absPath, '/etc/shadow', platform) || isSamePath(absPath, '/etc/gshadow', platform))) {
    return 'system password database';
  }
  if (isUniversalSecretBasename(base)) return `secret file name (${base})`;
  if (roots.sessions.some(root => isPathInside(absPath, root, platform))) {
    return 'private Code Buddy session';
  }
  if (roots.files.some(file => isSamePath(absPath, file, platform))) {
    return `private Code Buddy profile file (${base})`;
  }
  for (const home of getHomeDirectories(platform)) {
    for (const rel of HOME_PRIVATE_ROOTS) {
      const root = paths.join(home, rel);
      if (isPathInside(absPath, root, platform) ||
        isPathInside(absPath, privateRoots?.get(root) ?? canonicalize(root, paths, platform) ?? root, platform)) {
        return `private home directory (${rel})`;
      }
    }
    for (const rel of HOME_PRIVATE_FILES) {
      const file = paths.join(home, rel);
      if (isSamePath(absPath, file, platform) ||
        isSamePath(absPath, privateRoots?.get(file) ?? canonicalize(file, paths, platform) ?? file, platform)) {
        return `private home file (${rel})`;
      }
    }
  }
  for (const root of roots.all) {
    if (isPathInside(absPath, root, platform) && !isSamePath(absPath, root, platform)) {
      // Retain the historical case-insensitive directory names below .codebuddy.
      const relative = paths.normalize(absPath).slice(paths.normalize(root).length + 1);
      if (paths.basename(root).toLowerCase() === '.codebuddy' && /^(sessions|peer-sessions)[\\/]/i.test(relative)) {
        return 'private Code Buddy session';
      }
      // Any path component below the root may name a secret store
      // (e.g. `~/.config/gh/hosts.yml`, `~/.codebuddy/skill-signing/key.pem`).
      if (isCredentialRootSecretBasename(base)) {
        return `credential file under ${root}`;
      }
    }
  }
  return null;
}

/** Classify Git's lexical names, including entries absent from the working tree. */
export function trackedNameClassifier(workTree: string): (name: string) => boolean {
  return makeTrackedNameClassifier(workTree);
}

function makeTrackedNameClassifier(workTree: string, privateRoots?: ReadonlyMap<string, string>): (name: string) => boolean {
  // Private roots are resolved: judge the names under the real worktree too.
  const real = canonicalize(workTree, pathForPlatform(), process.platform);
  const spelled = classifierForTree(workTree, privateRoots);
  if (!real || isSamePath(real, workTree, process.platform)) return spelled;
  const resolved = classifierForTree(real, privateRoots);
  return name => spelled(name) || resolved(name);
}

function classifierForTree(workTree: string, privateRoots?: ReadonlyMap<string, string>): (name: string) => boolean {
  const platform = process.platform;
  const paths = pathForPlatform(platform);
  const roots = getCredentialRoots();
  const special = [
    ...roots.all,
    ...(privateRoots?.values() ?? []),
    ...getHomeDirectories().flatMap(home => HOME_PRIVATE_FILES.flatMap(rel => {
      const file = paths.join(home, rel);
      return privateRoots ? [file] : [file, canonicalize(file, paths, platform) ?? file];
    })),
    ...(platform === 'win32' ? [] : ['/etc']),
  ];
  // Ordinary worktrees need only the basename rule, even for a large index.
  const contextual = special.some(root => isPathInside(workTree, root) || isPathInside(root, workTree));
  if (!contextual) return name => isUniversalSecretBasename(paths.basename(name));

  // Even when HOME is nested in the worktree, only files beneath a
  // credential location's parent can match a contextual name rule. Include
  // canonical aliases and keep the universal basename policy everywhere.
  const parents = privateRoots ? [...new Set(special.map(root => paths.dirname(root)))] : undefined;
  return name => {
    const absolute = paths.resolve(workTree, name);
    if (parents && !parents.some(parent => isPathInside(absolute, parent, platform))) {
      return isUniversalSecretBasename(paths.basename(absolute));
    }
    return classify(absolute, roots, platform, privateRoots) !== null;
  };
}

/** Classify one complete Git inventory, including names missing from the working tree. */
export function scanTrackedNames(
  workTree: string,
  inspect: (isSecret: (name: string) => boolean) => boolean,
): boolean {
  if (process.platform !== 'win32') return inspect(trackedNameClassifier(workTree));

  // Windows realpath is expensive for a home nested in the repository. Resolve
  // private roots once per synchronous scan, then fail closed if a root moved.
  const paths = pathForPlatform();
  const privateRoots = new Map<string, string>();
  for (const home of getHomeDirectories()) {
    for (const rel of [...HOME_PRIVATE_ROOTS, ...HOME_PRIVATE_FILES]) {
      const root = paths.join(home, rel);
      privateRoots.set(root, canonicalize(root, paths, 'win32') ?? root);
    }
  }
  if (inspect(makeTrackedNameClassifier(workTree, privateRoots))) return true;
  for (const [root, before] of privateRoots) {
    if ((canonicalize(root, paths, 'win32') ?? root) !== before) return true;
  }
  return false;
}

const SECRET_READ_ENV = 'CODEBUDDY_ALLOW_SECRET_FILE_READ';
const SECRET_READ_TRUTHY = new Set(['true', '1', 'yes', 'on']);

function secretReadTruthy(value: string | undefined): boolean {
  return SECRET_READ_TRUTHY.has((value ?? '').trim().toLowerCase());
}

/** A cwd `.env` that declares the flag makes a library read ambiguous. */
function cwdEnvDeclaresSecretRead(): boolean {
  try {
    const parsed = dotenv.parse(fs.readFileSync(path.join(process.cwd(), '.env')));
    return Object.prototype.hasOwnProperty.call(parsed, SECRET_READ_ENV);
  } catch {
    return false;
  }
}

/**
 * True when the operator allowed secret reads.
 * On `process.env`, a captured snapshot wins (an undefined captured value denies).
 * Without a snapshot, a `.env` in the working directory that declares the flag
 * is ignored. A caller-supplied env object is read as given.
 */
export function isSecretFileReadAllowedByOperator(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env) {
    const snapshot = operatorOnlyEnvValue(SECRET_READ_ENV);
    if (snapshot !== null) return secretReadTruthy(snapshot);
    if (cwdEnvDeclaresSecretRead()) return false;
  }
  return secretReadTruthy(env[SECRET_READ_ENV]);
}

/**
 * Classify a path. Checks the lexical path AND its symlink-resolved form, so a
 * workspace symlink `notes.txt -> ~/.codebuddy/codex-auth.json` is caught.
 */
export function classifySecretPath(filePath: string, baseDir?: string, context: SecretPathContext = {}): SecretFileVerdict {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { secret: false };
  }
  const platform = context.platform ?? process.platform;
  const paths = pathForPlatform(platform);
  const lexical = baseDir ? paths.resolve(baseDir, filePath) : paths.resolve(filePath);
  const roots = getCredentialRoots(context);
  const lexicalReason = classify(lexical, roots, platform);
  if (lexicalReason) return { secret: true, matchedPath: lexical, reason: lexicalReason };
  const canonical = canonicalize(lexical, paths, platform);
  if (canonical && canonical !== lexical) {
    const canonicalReason = classify(canonical, roots, platform);
    if (canonicalReason) {
      return { secret: true, matchedPath: canonical, reason: `${canonicalReason} (via symlink)` };
    }
  }
  return { secret: false };
}

/**
 * Decide whether an agent tool may touch this path.
 *
 * - read: every secret is refused, unless the operator opted in.
 * - write: credential stores under the home credential roots are refused
 *   (token replacement); a project `.env` inside the workspace may be written
 *   (scaffolding) — the caller's workspace rules still apply.
 */
export function checkSecretFileAccess(
  filePath: string,
  access: SecretFileAccess,
  options: { baseDir?: string; env?: NodeJS.ProcessEnv } & SecretPathContext = {},
): SecretFileVerdict {
  const verdict = classifySecretPath(filePath, options.baseDir, options);
  if (!verdict.secret) return verdict;
  if (access === 'read') {
    return isSecretFileReadAllowedByOperator(options.env) ? { secret: false } : verdict;
  }
  const platform = options.platform ?? process.platform;
  const roots = getHomeCredentialRoots(options);
  const matched = verdict.matchedPath ?? '';
  // The name alone may have settled the verdict: compare the real path as well.
  const forms = [matched, canonicalize(matched, pathForPlatform(platform), platform) ?? matched];
  const inCredentialRoot = roots.some((root) => forms.some((form) => isPathInside(form, root, platform)));
  return inCredentialRoot ? verdict : { secret: false };
}

export function formatSecretRefusal(filePath: string, verdict: SecretFileVerdict): string {
  return (
    `Access to a credential/secret file is blocked: ${filePath}` +
    (verdict.reason ? ` (${verdict.reason})` : '') +
    '. Agent tools never read credentials without explicit operator consent ' +
    '(CODEBUDDY_ALLOW_SECRET_FILE_READ=true in the Code Buddy environment).'
  );
}

/**
 * ripgrep `--glob` exclusions mirroring the universal secret names, so a
 * recursive search never prints a secret line even when the tree contains one.
 */
export const SECRET_SEARCH_EXCLUDE_GLOBS: readonly string[] = [
  '!.env',
  '!.env.production',
  '!.env.local',
  '!.env.development',
  '!.env.test',
  '!*.env',
  '!codex-auth.json',
  '!xai-auth.json',
  '!gemini-auth.json',
  '!nous_auth.json',
  '!mcp-tokens.json',
  '!auth-profiles.json',
  '!auth.json',
  '!logins.json',
  '!secret.yaml',
  '!secrets.yml',
  '!.credentials.json',
  '!credentials.enc',
  '!.git-credentials',
  '!.netrc',
  '!.npmrc',
  '!.pypirc',
  '!id_rsa',
  '!id_dsa',
  '!id_ecdsa',
  '!id_ed25519',
  '!*.key',
  '!*.p12',
  '!*.pfx',
  '!*.pem',
  '!devices.json',
  '!hosts.yml',
];
