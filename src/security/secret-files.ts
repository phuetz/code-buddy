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
import { exactPath, restrictionPath, pathForPlatform } from './path-comparison.js';
import { canonicalViaExistingAncestor, realPathOf } from './protected-project-paths.js';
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
export const HOME_CREDENTIAL_ROOTS: readonly string[] = [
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
  'skill-signing/key.pem', 'companion/migration.key', 'life/meals.key',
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
export const isEnvTemplate = (name: string): boolean => templateNames.has(name);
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
    return !isEnvTemplate(lower);
  }
  if (lower.endsWith('.env')) return true;
  if (/^(secrets?|credentials?|tokens?|passwords?)\.(csv|tsv|json|db|sqlite|sqlite3)$/.test(lower)) return true;
  if (UNIVERSAL_SECRET_EXACT.has(lower)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(lower)) return true;
  if (/\.(key|p12|pfx|keystore|jks)$/.test(lower)) return true;
  return false;
}

const PASSWORD_DATABASES = ['/etc/shadow', '/etc/gshadow'];
export const HOME_SECRET_NAMES = [...HOME_PRIVATE_ROOTS, ...HOME_CREDENTIAL_ROOTS.filter(dir => dir !== '.config'),
  '.config/gh', '.config/gcloud', '.docker', '.gitconfig', '.env', ...UNIVERSAL_SECRET_EXACT_BASENAMES];

/** Fixed exclusions also protect names not created yet on Seatbelt. */
export function sandboxCredentialPaths(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const profile = getConfiguredCodeBuddyHome(env);
  const stores = [...PROFILE_SESSION_DIRS, ...PROFILE_CREDENTIAL_DIRS, ...PROFILE_CREDENTIAL_FILES];
  return [...PASSWORD_DATABASES, '/etc/passwd', '/etc/sudoers', '/etc/security',
    ...HOME_SECRET_NAMES.map(name => path.join(home, name)),
    ...(profile ? stores.map(name => path.resolve(profile, name)) : [])];
}

const isFolder = (file: string) => { try { return fs.statSync(file).isDirectory(); } catch { return false; } };

export function outermostHides(paths: string[]): string[] {
  const all = new Set(paths);
  return [...all].filter(file => {
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) if (all.has(dir)) return false;
    return true;
  });
}

/**
 * Existing targets that a Linux mount can cover. A mount follows links, so each
 * target is covered once, at its real path. A dangling link has nothing to read.
 */
export function credentialMounts(paths: string[]): Array<{ file: string; directory: boolean }> {
  const targets = paths.flatMap(file => { try { return [realPathOf(file)]; } catch { return []; } });
  return outermostHides(targets).flatMap(file => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat ? [{ file, directory: stat.isDirectory() }] : [];
  });
}

/** Past this many directories outside the mounted roots, what remains is protected without being listed. */
const OUTSIDE_DIRECTORY_LIMIT = 500;
/** Every engine shows these folders as they are: a link to them gives nothing more. */
const SYSTEM_FOLDER = /^\/(?:usr|bin|sbin|lib\d*|proc|sys|dev)(?:\/|$)/;

/** The programs of the project may read these files (docs/securite/commandes.md). */
const ENV_FILE = /^(?:\.env(?:\.|$)|.*\.env$)/i;
const isPrivateName = (name: string) => HOME_PRIVATE_ROOTS.includes(name) ||
  (!ENV_FILE.test(name) && isUniversalSecretBasename(name));

/** Only inspect names. A failed directory listing protects that subtree. Links to a directory are followed once. */
export function workspaceCredentialPaths(roots: string[], home = os.homedir(), env = process.env, exists: (file: string) => boolean = fs.existsSync): string[] {
  const real = (file: string) => { try { return realPathOf(file); } catch { return path.resolve(file); } };
  const readable = [...new Set(roots.filter(Boolean).map(real))];
  const mounted = readable.filter(root => root !== path.parse(root).root);
  const holdsRoot = (dir: string) => mounted.some(root => exactPath(root).inside(dir));
  const configured = getConfiguredCodeBuddyHome(env);
  const profile = configured && real(configured);
  const hidden = new Set(sandboxCredentialPaths(home, env));
  // A full host bind must keep an unrelated private profile opaque too.
  if (profile && exists(profile) && (mounted.some(root => restrictionPath(profile).inside(root)) ||
      (readable.length !== mounted.length && !holdsRoot(profile)))) hidden.add(profile);
  const seen = new Set<string>();
  function visit(root: string, kind: 'home' | 'store' | 'profile' | 'project') {
    const pending = [root];
    const classified = kind === 'project' ? trackedNameClassifier(root) : undefined;
    let outside = 0;
    while (pending.length) {
      const dir = pending.pop()!;
      const inside = mounted.some(r => exactPath(dir).inside(r));
      // A project below the profile has its own inventory.
      if (hidden.has(dir) || seen.has(kind + dir) || (kind === 'profile' && inside)) continue;
      seen.add(kind + dir);
      if (!inside && ++outside > OUTSIDE_DIRECTORY_LIMIT && !holdsRoot(dir)) { hidden.add(dir); continue; }
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && (code !== 'ENOTDIR' || isUniversalSecretBasename(path.basename(dir)))) hidden.add(dir);
        continue;
      }
      for (const entry of entries) {
        const file = path.join(dir, entry.name);
        const target = entry.isSymbolicLink() ? real(file) : file;
        const protect = kind === 'home' ? isUniversalSecretBasename(entry.name)
          : kind !== 'project' ? isCredentialRootSecretBasename(entry.name) && !(kind === 'profile' && holdsRoot(file))
          : isPrivateName(entry.name) || (!ENV_FILE.test(entry.name) && classified!(path.relative(root, file)));
        // A second name for the workspace or its parents adds nothing to hide or to visit.
        if (target !== file && (holdsRoot(target) || (!protect && SYSTEM_FOLDER.test(target)))) continue;
        if (protect || (target !== file && kind !== 'home' && isPrivateName(path.basename(target)))) {
          hidden.add(target !== file && !protect || mounted.some(r => exactPath(target).inside(r)) ? target : file);
        } else if (kind !== 'home' && (entry.isDirectory() || (target !== file && isFolder(target)))) pending.push(target);
      }
    }
  }
  visit(real(home), 'home');
  if (profile) visit(profile, 'profile');
  // Only a bind of the whole host exposes this store outside the project.
  if (readable.length !== mounted.length) visit(real(path.join(home, '.config')), 'store');
  for (const root of mounted) {
    visit(root, 'project');
  }
  return outermostHides([...hidden].flatMap(file => [file, real(file)]));
}

/** Inspect a Windows brace list without expanding a glob or reading the filesystem. */
export function isWindowsCredentialPattern(filePath: string): boolean {
  const base = path.win32.basename(filePath);
  const open = base.indexOf('{');
  if (open < 0 || !base.endsWith('}') || !base.includes(',', open)) return false;
  const prefix = base.slice(0, open);
  const inSecrets = !prefix && path.win32.basename(path.win32.dirname(filePath)).toLowerCase() === 'secrets';
  return base.slice(open + 1, -1).split(',').some(name =>
    isUniversalSecretBasename(prefix + name) || (inSecrets && /^(env|key)$/i.test(name))
  );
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
  privatePaths?: ReturnType<typeof privateHomePaths>;
}

function privateHomePaths(homes: string[], paths: PathOps) {
  return homes.flatMap(home => [
    ...HOME_PRIVATE_ROOTS.map(rel => ({ name: paths.join(home, rel), rel, directory: true })),
    ...HOME_PRIVATE_FILES.map(rel => ({ name: paths.join(home, rel), rel, directory: false })),
  ]);
}

// Build the lexical names once. A native alias can change between any two
// operands, even if it points back to its original target at the end.
function credentialRootResolver(platform: NodeJS.Platform, forCommand = false): () => CredentialRoots {
  const paths = pathForPlatform(platform);
  const homes = getHomeDirectories(platform);
  const profiles = homes.map(home => paths.join(home, '.codebuddy'));
  const configured = getConfiguredCodeBuddyHome();
  const profile = configured ? paths.resolve(configured) : undefined;
  if (profile) profiles.push(profile);

  const privatePaths = forCommand ? privateHomePaths(homes, paths) : undefined;
  const directories = homes.flatMap(home =>
    [...HOME_CREDENTIAL_ROOTS, ...HOME_PRIVATE_ROOTS].map(rel => paths.join(home, rel)));
  if (profile) {
    for (const rel of PROFILE_CREDENTIAL_DIRS) directories.push(paths.join(profile, ...rel.split('/')));
  }
  const files = profile ? PROFILE_CREDENTIAL_FILES.map(rel => paths.join(profile, rel)) : [];
  const sessions = [...new Set(profiles)].flatMap(store => PROFILE_SESSION_DIRS.map(rel => paths.join(store, rel)));

  function aliases(names: string[]): string[] {
    const result = new Set<string>();
    for (const name of names) {
      result.add(name);
      const canonical = canonicalize(name, paths, platform);
      if (canonical) result.add(canonical);
    }
    return [...result];
  }
  return () => {
    const roots = aliases(directories);
    const privateFiles = aliases(files);
    const sessionRoots = aliases(sessions);
    return {
      all: [...new Set([...roots, ...sessionRoots, ...privateFiles])],
      sessions: sessionRoots,
      files: privateFiles,
      privatePaths,
    };
  };
}

function getCredentialRoots(context: SecretPathContext = {}): CredentialRoots {
  return credentialRootResolver(context.platform ?? process.platform)();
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
    PASSWORD_DATABASES.some(file => restrictionPath(absPath, platform).same(file))) {
    return 'system password database';
  }
  if (platform === 'win32' && isWindowsCredentialPattern(absPath)) return 'credential file pattern';
  if (isUniversalSecretBasename(base)) return `secret file name (${base})`;
  if (roots.sessions.some(root => restrictionPath(absPath, platform).inside(root))) {
    return 'private Code Buddy session';
  }
  if (roots.files.some(file => restrictionPath(absPath, platform).same(file))) {
    return `private Code Buddy profile file (${base})`;
  }
  // A tracked-name classifier can outlive a command and its HOME.
  const privatePaths = roots.privatePaths ?? privateHomePaths(getHomeDirectories(platform), paths);
  for (const { name, rel, directory } of privatePaths) {
    const matches = (file: string, root: string, system: NodeJS.Platform) =>
      directory ? restrictionPath(file, system).inside(root) : restrictionPath(file, system).same(root);
    if (matches(absPath, name, platform) ||
      matches(absPath, privateRoots?.get(name) ?? canonicalize(name, paths, platform) ?? name, platform)) {
      return `private home ${directory ? 'directory' : 'file'} (${rel})`;
    }
  }
  for (const root of roots.all) {
    if (restrictionPath(absPath, platform).inside(root) && !restrictionPath(absPath, platform).same(root)) {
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
  if (!real || exactPath(real, process.platform).same(workTree)) return spelled;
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
  const contextual = special.some(root => restrictionPath(workTree).inside(root) || restrictionPath(root).inside(workTree));
  if (!contextual) return name => isUniversalSecretBasename(paths.basename(name));

  // Even when HOME is nested in the worktree, only files beneath a
  // credential location's parent can match a contextual name rule. Include
  // canonical aliases and keep the universal basename policy everywhere.
  const parents = privateRoots ? [...new Set(special.map(root => paths.dirname(root)))] : undefined;
  return name => {
    const absolute = paths.resolve(workTree, name);
    if (parents && !parents.some(parent => restrictionPath(absolute, platform).inside(parent))) {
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
  const platform = context.platform ?? process.platform;
  return classifyPath(filePath, baseDir, platform, () => getCredentialRoots(context));
}

/** Scoped to one synchronous command. Only simulated platforms have no live aliases. */
export function commandCredentialGuard(platform: NodeJS.Platform) {
  const resolve = credentialRootResolver(platform, true);
  const initial = resolve();
  const current = platform === process.platform ? resolve : () => initial;
  return {
    roots: initial.all,
    isSecret: (file: string) => classifyPath(file, undefined, platform, current).secret,
  };
}

function classifyPath(
  filePath: string, baseDir: string | undefined, platform: NodeJS.Platform, resolve: () => CredentialRoots,
): SecretFileVerdict {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { secret: false };
  }
  const paths = pathForPlatform(platform);
  const lexical = baseDir ? paths.resolve(baseDir, filePath) : paths.resolve(filePath);
  const roots = resolve();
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
  const inCredentialRoot = roots.some((root) => forms.some((form) => restrictionPath(form, platform).inside(root)));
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

// Exclude every .env. suffix except the exact public templates. A positive
// rg glob would override caller filters and hide unrelated files. At each
// prefix reject both premature endings and the first unexpected character.
function privateEnvGlobs(prefix = '.env.'): string[] {
  const next = new Set(policy.envTemplates.filter(name => name.startsWith(prefix))
    .map(name => name.charAt(prefix.length)).filter(Boolean));
  const globs = templateNames.has(prefix) ? [] : ['!' + prefix];
  if (!next.size) return [...globs, '!' + prefix + '?*'];
  globs.push('!' + prefix + '[!' + [...next].join('') + ']*');
  for (const letter of next) globs.push(...privateEnvGlobs(prefix + letter));
  return globs;
}

/**
 * ripgrep `--glob` exclusions mirroring the universal secret names, so a
 * recursive search never prints a secret line even when the tree contains one.
 */
export const SECRET_SEARCH_EXCLUDE_GLOBS: readonly string[] = [
  '!.env',
  ...privateEnvGlobs(),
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
  '!{secret,secrets,credential,credentials,token,tokens,password,passwords}.{csv,tsv,json,db,sqlite,sqlite3}',
  '!id_{rsa,dsa,ecdsa,ed25519}_sk',
  '!*.keystore',
  '!*.jks',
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
