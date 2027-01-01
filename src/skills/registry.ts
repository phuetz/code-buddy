/**
 * Skill Registry
 *
 * Three-tier skill loading system (workspace > managed > bundled).
 * Supports lazy loading, caching, and file watching.
 */

import { SkillRegistryShutdownError, StaleSkillReadError } from './registry-errors.js';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import type {
  Skill,
  SkillTier,
  SkillSourceOrigin,
  SkillRegistryConfig,
  SkillMatch,
  SkillSearchOptions,
  UnifiedSkill,
} from './types.js';
import { DEFAULT_SKILL_REGISTRY_CONFIG, SKILL_SOURCE_PRIORITIES } from './types.js';
import { parseSkillFile, validateSkill } from './parser.js';
import {
  skillMdToUnified,
  type LegacySkill,
} from './adapters/index.js';
import {
  buildSkillFirewallReport,
  scanDeniesInstall,
  scanFile as scanSkillFile,
  scanSkillFirewall,
  type ScanFinding,
} from '../security/skill-scanner.js';
import { exactPath, restrictionPath } from '../security/path-comparison.js';
import { pathSpelling } from '../security/protected-project-paths.js';
import { compareEntry, sameNativeFile, type EntryMatch } from './skill-path.js';
import { getSkillsHub } from './hub.js';
import {
  awaitSkillRegistryWatchersClosed,
  bindSkillRegistryWatch,
  pauseSkillRegistryWatching,
} from './skill-registry-watch.js';
import { logger } from '../utils/logger.js';

export { awaitSkillRegistryWatchersClosed, pauseSkillRegistryWatching };

// ============================================================================
// Skill Registry Class
// ============================================================================

/** Watchers whose close was started but whose handle may still be held. */
const pendingWatcherCloses = new Set<Promise<void>>();

/** A watcher that already errored never emits 'close': never wait forever. */
const WATCHER_CLOSE_TIMEOUT_MS = 2000;

/** Kernel/user watch quotas. Node maps a full inotify table to these codes. */
const WATCH_RESOURCE_ERROR_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE']);

/** Bound on-demand rescans so a hot get() loop cannot hammer the disk. */
const ON_DEMAND_RESCAN_MIN_MS = 200;
const COMPARISON_RETRY = 'comparison';

export interface SkillWatchHealth {
  watcherCount: number;
  degraded: boolean;
  reason: string | null;
}

function readInotifyLimit(name: 'max_user_watches' | 'max_user_instances'): string | null {
  try {
    return fs.readFileSync(`/proc/sys/fs/inotify/${name}`, 'utf8').trim();
  } catch {
    return null;
  }
}

function watchResourceHint(): string {
  if (process.platform !== 'linux') {
    return 'the operating system refused a filesystem watcher';
  }
  const maxWatches = readInotifyLimit('max_user_watches') ?? '?';
  const maxInstances = readInotifyLimit('max_user_instances') ?? '?';
  return (
    `inotify limit exhausted (fs.inotify.max_user_watches=${maxWatches}, ` +
    `fs.inotify.max_user_instances=${maxInstances})`
  );
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function temporaryReadError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function sourceKey(file: string): string {
  return file.startsWith('legacy://') ? file : pathSpelling(file);
}

function sameEntry(a: string, b: string): boolean {
  return compareEntry(a, b) === true;
}

// Both arguments are spelling keys. A folded prefix only selects the
// directory to inspect, even when folding changes a component's length.
function compareSource(file: string, root: string): EntryMatch {
  if (file.startsWith('legacy://')) return false;
  if (exactPath(file).inside(root)) return true;
  const suffix = restrictionPath(file).relativeTo(root);
  if (suffix === null) return false;
  let prefix = file;
  const depth = suffix ? suffix.split('/').length : 0;
  for (let i = 0; i < depth; i++) prefix = path.dirname(prefix);
  return compareEntry(prefix, root);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorCode(error) ?? String(error));
}

function lockedFinding(finding: ScanFinding): boolean {
  return finding.pattern === 'special-file-not-read' && !!finding.readErrorCode;
}

// Score each scan independently. The package and file scans can see the same
// low finding, and an unread directory must not hide a separate refusal.
function deniesWithoutLocks(file: string, findings: ScanFinding[]): boolean {
  const remaining = findings.filter(f => !lockedFinding(f));
  return remaining.length > 0 && buildSkillFirewallReport(file, [
    { file, findings: remaining, scannedAt: Date.now() },
  ]).verdict !== 'allow';
}

// Never infer identity from a zero inode or by following a symbolic link.
function fileIdentity(file: string): string | undefined {
  try {
    const info = fs.lstatSync(file, { bigint: true });
    if (info.isFile() && info.ino !== 0n) return `${info.dev}:${info.ino}`;
  } catch {
    // Discovery is not authorization. The normal read and scanner still run.
  }
  return undefined;
}

function distinctFiles(files: string[]): string[] {
  if (files.length < 2) return files;
  const seen = new Set<string>();
  return files.filter(file => {
    const id = fileIdentity(file);
    if (!id) return true;
    // Different package directories must each pass their own firewall.
    const key = `${path.dirname(file)}:${id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function trackWatcherClose(watcher: fs.FSWatcher): void {
  const closed = new Promise<void>(resolve => {
    watcher.once('close', () => resolve());
    const timer = setTimeout(resolve, WATCHER_CLOSE_TIMEOUT_MS);
    timer.unref?.();
  });
  pendingWatcherCloses.add(closed);
  void closed.then(() => pendingWatcherCloses.delete(closed));
}

function loadCompletion() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject, restarted: false, refresh: false };
}

export class SkillRegistry extends EventEmitter {
  private config: SkillRegistryConfig;
  private skills: Map<string, Skill> = new Map();
  private skillsByTier: Map<SkillTier, Map<string, Skill>> = new Map();
  private candidatesByName: Map<
    string,
    Map<string, { skill: Skill; origin: SkillSourceOrigin; priority: number; identity?: string; content?: string }>
  > = new Map();
  private watchers: Map<string, fs.FSWatcher> = new Map();
  private loaded: boolean = false;
  private watchingPauses = 0;
  private resumeWatchingAfterPause = false;
  private loadGeneration = 0;
  private pendingLoad?: ReturnType<typeof loadCompletion>;
  private changedDuringLoad = false;
  private watchErrors = new Map<string, { source: string; reason: string; quota: boolean }>();
  private retryErrors?: Set<string>;
  // An optional directory absent since startup is not a lost root to poll.
  // Keep the last spelling only for retirement, never to grant an origin.
  private knownWatchRoots = new Map<string, { tier: SkillTier; current: string; former: Set<string> }>();
  private missingWatchRoots = new Set<string>();
  private lastOnDemandRescanAt = 0;

  private readonly watchFn: typeof fs.watch;

  constructor(
    config: Partial<SkillRegistryConfig> & { watchFn?: typeof fs.watch } = {}
  ) {
    super();
    const { watchFn, ...rest } = config;
    const derivedWorkspaceSiblings = SkillRegistry.deriveWorkspaceSiblingPaths(rest.workspacePath);
    const derivedManagedAgentsPath = SkillRegistry.deriveManagedAgentsPath(rest.managedPath);

    this.config = {
      ...DEFAULT_SKILL_REGISTRY_CONFIG,
      agentsWorkspacePath: derivedWorkspaceSiblings.agentsWorkspacePath,
      claudeWorkspacePath: derivedWorkspaceSiblings.claudeWorkspacePath,
      agentsManagedPath: derivedManagedAgentsPath,
      ...rest,
    };
    this.watchFn = watchFn ?? fs.watch;

    // Initialize tier maps
    this.skillsByTier.set('workspace', new Map());
    this.skillsByTier.set('managed', new Map());
    this.skillsByTier.set('bundled', new Map());
  }

  private static deriveWorkspaceSiblingPaths(workspacePath: string | undefined): {
    agentsWorkspacePath: string;
    claudeWorkspacePath: string;
  } {
    if (workspacePath === undefined || workspacePath === '.codebuddy/skills') {
      return {
        agentsWorkspacePath: '.agents/skills',
        claudeWorkspacePath: '.claude/skills',
      };
    }
    if (!workspacePath) {
      return { agentsWorkspacePath: '', claudeWorkspacePath: '' };
    }
    const normalized = path.normalize(workspacePath);
    if (
      path.basename(normalized) === 'skills' &&
      path.basename(path.dirname(normalized)) === '.codebuddy'
    ) {
      const rootDir = path.dirname(path.dirname(normalized));
      return {
        agentsWorkspacePath: path.join(rootDir, '.agents', 'skills'),
        claudeWorkspacePath: path.join(rootDir, '.claude', 'skills'),
      };
    }
    return { agentsWorkspacePath: '', claudeWorkspacePath: '' };
  }

  private static deriveManagedAgentsPath(managedPath: string | undefined): string {
    if (managedPath === undefined || managedPath === '~/.codebuddy/skills') {
      return '~/.agents/skills';
    }
    if (!managedPath) {
      return '';
    }
    const normalized = path.normalize(managedPath);
    if (
      path.basename(normalized) === 'skills' &&
      path.basename(path.dirname(normalized)) === '.codebuddy'
    ) {
      const homeRoot = path.dirname(path.dirname(normalized));
      return path.join(homeRoot, '.agents', 'skills');
    }
    return '';
  }

  /**
   * Ordered skill sources from lowest priority (loaded first) to highest priority (loaded last).
   */
  private getOrderedSources(): Array<{
    origin: SkillSourceOrigin;
    tier: SkillTier;
    dirPath: string;
    priority: number;
  }> {
    return [
      {
        origin: 'bundled',
        tier: 'bundled',
        dirPath: this.config.bundledPath,
        priority: SKILL_SOURCE_PRIORITIES['bundled'],
      },
      {
        origin: 'managed-agents',
        tier: 'managed',
        dirPath: this.config.agentsManagedPath ?? '',
        priority: SKILL_SOURCE_PRIORITIES['managed-agents'],
      },
      {
        origin: 'managed-codebuddy',
        tier: 'managed',
        dirPath: this.config.managedPath,
        priority: SKILL_SOURCE_PRIORITIES['managed-codebuddy'],
      },
      {
        origin: 'workspace-claude',
        tier: 'workspace',
        dirPath: this.config.claudeWorkspacePath ?? '',
        priority: SKILL_SOURCE_PRIORITIES['workspace-claude'],
      },
      {
        origin: 'workspace-agents',
        tier: 'workspace',
        dirPath: this.config.agentsWorkspacePath ?? '',
        priority: SKILL_SOURCE_PRIORITIES['workspace-agents'],
      },
      {
        origin: 'workspace-codebuddy',
        tier: 'workspace',
        dirPath: this.config.workspacePath,
        priority: SKILL_SOURCE_PRIORITIES['workspace-codebuddy'],
      },
    ];
  }

  private getWatchedSources() {
    return this.getOrderedSources().filter(s => s.tier !== 'bundled' && s.dirPath);
  }

  private inferSourceOrigin(filePath: string, tier: SkillTier): SkillSourceOrigin {
    if (!filePath || filePath.startsWith('legacy://')) {
      return tier === 'bundled'
        ? 'bundled'
        : tier === 'managed'
          ? 'managed-codebuddy'
          : 'workspace-codebuddy';
    }
    const resolvedFile = sourceKey(filePath);
    let fallback = this.defaultOrigin(resolvedFile, tier);
    // Overlapping configured roots resolve to the winner of the initial load.
    for (const source of this.getOrderedSources().reverse()) {
      if (!source.dirPath) continue;
      const root = this.resolvePath(source.dirPath);
      const resolvedRoot = sourceKey(root);
      const match = this.trackComparison(resolvedFile, compareSource(resolvedFile, resolvedRoot));
      if (match === true) {
        // A late expansion may already belong to a neighbor. Check its
        // registrations by existence, never retarget an existing watcher.
        const watched = this.knownWatchRoots.get(this.watcherKey(source.tier, root));
        if (watched?.current === root && resolvedRoot !== root) watched.former.add(resolvedRoot);
        return source.origin;
      }
      // An uncertain custom root may cap the fallback, never raise it.
      if (match !== false && source.priority < SKILL_SOURCE_PRIORITIES[fallback]) {
        fallback = source.origin;
      }
    }
    return fallback;
  }

  private defaultOrigin(resolvedFile: string, tier: SkillTier): SkillSourceOrigin {
    const normalized = resolvedFile.split(path.sep).join('/');
    if (tier === 'managed') {
      return normalized.includes('/.agents/skills/') ? 'managed-agents' : 'managed-codebuddy';
    }
    if (tier === 'workspace') {
      if (normalized.includes('/.agents/skills/')) return 'workspace-agents';
      if (normalized.includes('/.claude/skills/')) return 'workspace-claude';
      return 'workspace-codebuddy';
    }
    return 'bundled';
  }

  private getFirewallScanTarget(sourcePath: string): string {
    const base = path.basename(sourcePath).toLowerCase();
    if (base !== 'skill.md') {
      return sourcePath;
    }
    const parentDir = path.resolve(path.dirname(sourcePath));
    const parentKey = sourceKey(parentDir);
    for (const source of this.getOrderedSources()) {
      if (!source.dirPath) continue;
      if (sameEntry(sourceKey(this.resolvePath(source.dirPath)), parentKey)) {
        return sourcePath;
      }
    }
    return parentDir;
  }

  // ==========================================================================
  // Loading
  // ==========================================================================

  /**
   * Overlapping loads share the latest result (including failure). Shutdown
   * rejects all pending callers with AbortError, even if a read never returns.
   */
  load(): Promise<void> {
    if (this.loaded && this.config.cacheEnabled) {
      return this.pendingLoad?.promise ?? Promise.resolve();
    }

    // Allow one replacement to supersede an in-flight read. Further ordinary
    // loads must let that pass finish, even when the cache is disabled.
    if (this.pendingLoad?.restarted) {
      if (!this.config.cacheEnabled) this.pendingLoad.refresh = true;
      return this.pendingLoad.promise;
    }
    return this.startLoad();
  }

  private startLoad(): Promise<void> {
    if (this.pendingLoad) this.pendingLoad.restarted = true;
    // Publish the completion before watch errors or other synchronous listeners
    // can start another pass. No pass waits for an earlier pass to unwind.
    const pending = this.pendingLoad ??= loadCompletion();
    pending.refresh = false;
    let generation = ++this.loadGeneration;
    // At most two synchronous reconciliations, including listener requests.
    // Invalidate earlier file reads and watchers just as for a new load.
    const reconcile = () => {
      if (!pending.refresh) return;
      pending.refresh = false;
      generation = ++this.loadGeneration;
      this.resetSources();
      if (generation === this.loadGeneration) this.rescanWatchedTiersSync(true);
    };
    void this.loadSources(generation).then(() => {
      if (generation !== this.loadGeneration) return;
      const publish = () => {
        if (pending.refresh) return;
        this.loaded = true;
        this.emit('registry:reloaded', this.skills.size);
      };
      reconcile();
      if (generation !== this.loadGeneration) return;
      publish();
      if (generation !== this.loadGeneration) return;
      // Either scan or publication listeners may request the final read.
      // Notify caches again if the initial publication triggered a change.
      if (pending.refresh) {
        reconcile();
        if (generation !== this.loadGeneration) return;
        publish();
        if (generation !== this.loadGeneration) return;
      }
      // A listener requesting another pass from the final synchronous scan
      // could keep every caller pending forever. Never publish stale success.
      if (pending.refresh) {
        this.resetSources(false);
        throw new Error('Cannot complete recursive uncached skill load');
      }
      this.pendingLoad = undefined;
      pending.resolve();
    }).catch(error => {
      if (generation !== this.loadGeneration) return;
      this.pendingLoad = undefined;
      this.loaded = false;
      this.stopWatching();
      pending.reject(error);
    });
    return pending.promise;
  }

  /** Join an existing load without starting a new pass or reviving a stopped registry. */
  async waitForCurrentLoad(): Promise<void> {
    while (this.pendingLoad) await this.pendingLoad.promise;
    this.assertLoaded();
  }

  /** Check again after awaiting a different subsystem during initialization. */
  assertLoaded(): void {
    if (!this.loaded) throw new DOMException('Skill registry is no longer loaded', 'AbortError');
  }

  private resetSources(observe = true): void {
    this.skills.clear();
    this.candidatesByName.clear();
    this.knownWatchRoots.clear();
    this.missingWatchRoots.clear();
    for (const tierMap of this.skillsByTier.values()) {
      tierMap.clear();
    }

    // Load in explicit priority order (lower priority first, higher priority overwrites)
    this.loaded = false;
    this.changedDuringLoad = false;
    this.watchErrors.clear();
    // Observe before reading. Coalesce events during the asynchronous load
    // into a single reconciliation before publishing the registry.
    if (observe && this.config.watchEnabled) {
      this.stopWatching();
      this.startWatching(false);
    }
  }

  private async loadSources(generation: number): Promise<void> {
    this.resetSources();
    const skippedRoots: string[] = [];
    for (const source of this.getOrderedSources()) {
      if (generation !== this.loadGeneration) return;
      await this.loadTier(source.tier, source.dirPath, source.origin, generation, skippedRoots);
    }
    if (generation !== this.loadGeneration) return;
    // A missing root has no observer to tell us it appeared during a later read.
    if (this.changedDuringLoad || skippedRoots.some(root => fs.existsSync(root))) {
      if (this.config.watchEnabled) this.startWatching(false);
      if (generation !== this.loadGeneration) return;
      this.rescanWatchedTiersSync();
      if (generation !== this.loadGeneration) return;
    }
  }

  private rememberWatchRoot(tier: SkillTier, root: string): void {
    const watch = this.watcherKey(tier, root);
    const previous = this.knownWatchRoots.get(watch);
    const current = sourceKey(root);
    const former = previous?.former ?? new Set<string>();
    this.knownWatchRoots.set(watch, { tier, current, former });
    // A rescan may see a reassignment before the old directory disappears.
    // Keep checking roots with live registrations, including after EACCES.
    if (previous && previous.current !== current) former.add(previous.current);
    former.delete(current);
    this.recheckFormerRoots(tier, former);
  }

  private recheckFormerRoots(tier: SkillTier, former: Set<string>): void {
    const generation = this.loadGeneration;
    for (const old of former) {
      const missing = this.sourceMissing(old);
      if (generation !== this.loadGeneration) return;
      // A synchronous error listener may replace a candidate or shut down the registry.
      const errors = new Map<string, unknown>();
      let retained = false;
      this.revokeCandidates((key, skill) => {
        if (skill.tier !== tier) return false;
        const match = this.trackComparison(key, compareSource(key, old));
        if (match === false) return false;
        // A locked, differently spelled neighbor may still be independent.
        // The directory can outlive its last manifest. Probe the registered
        // key, never the short spelling which now belongs to another root.
        if (!(match instanceof Error) && (missing || this.sourceMissing(key, errors))) return true;
        retained = true;
        return false;
      });
      if (generation !== this.loadGeneration) return;
      if (!retained) former.delete(old);
      for (const [file, error] of errors) {
        this.reportWatchError(file, error);
        if (generation !== this.loadGeneration) return;
      }
    }
  }

  private observeLoadedRoot(tier: SkillTier, resolvedPath: string): void {
    const generation = this.loadGeneration;
    if (tier !== 'bundled') this.rememberWatchRoot(tier, resolvedPath);
    if (generation !== this.loadGeneration) return;

    // A later tier may have appeared while an earlier one was being read.
    // Leave refused handles to the normal on-demand retry cycle.
    if (this.config.watchEnabled && tier !== 'bundled' && !this.watchingPauses &&
        !this.watchers.has(this.watcherKey(tier, resolvedPath)) &&
        ![...this.watchErrors.values()].some(error => error.source === sourceKey(resolvedPath)) &&
        this.isDirectory(resolvedPath)) {
      this.watchRoot(tier, resolvedPath, false);
    }
  }

  /**
   * Load skills from a specific tier
   */
  private async loadTier(
    tier: SkillTier,
    dirPath: string,
    origin: SkillSourceOrigin,
    generation: number,
    skippedRoots: string[]
  ): Promise<void> {
    if (!dirPath) {
      return;
    }

    const resolvedPath = this.resolvePath(dirPath);

    if (!fs.existsSync(resolvedPath)) {
      if (tier !== 'bundled') skippedRoots.push(resolvedPath);
      return;
    }

    this.observeLoadedRoot(tier, resolvedPath);
    if (generation !== this.loadGeneration) return;

    let files: string[];
    try {
      const entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true });
      if (generation !== this.loadGeneration) return;
      files = this.collectSkillFiles(resolvedPath, entries);
    } catch (error) {
      if (this.isEnoent(error)) return;
      throw error;
    }

    for (const file of files) {
      if (generation !== this.loadGeneration) return;
      try {
        const { skill, content } = await this.loadSkillFile(file, tier);
        if (generation !== this.loadGeneration) return;
        this.registerSkill(skill, content, origin);
      } catch (error) {
        if (generation !== this.loadGeneration) return;
        if (temporaryReadError(error)) this.reportWatchError(file, error);
        else if (!this.isEnoent(error)) this.emit('skill:error', file, asError(error));
      }
    }
  }

  /**
   * Find all SKILL.md files in a directory
   */
  private collectSkillFiles(
    dirPath: string, entries: fs.Dirent[], unread?: Set<string>
  ): string[] {
    const generation = this.loadGeneration;
    const files: string[] = [];
    for (const entry of entries) {
      if (generation !== this.loadGeneration) return [];
      const file = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const manifests = this.childManifests(file);
        if (manifests) files.push(...manifests);
        else unread?.add(sourceKey(file));
      } else if (this.isSkillFilename(entry.name)) {
        files.push(file);
      }
    }
    return distinctFiles(files);
  }

  private childManifests(directory: string): string[] | undefined {
    try {
      return fs.readdirSync(directory)
        .filter(name => name.toLowerCase() === 'skill.md')
        .map(name => path.join(directory, name));
    } catch (error) {
      if (this.directoryDisappeared(directory, error)) return [];
      this.reportWatchError(directory, error);
      return undefined;
    }
  }

  /**
   * Load a single skill file
   */
  private async loadSkillFile(filePath: string, tier: SkillTier): Promise<{ skill: Skill; content: string }> {
    const content = await fs.promises.readFile(filePath, 'utf-8');
    const skill = parseSkillFile(content, filePath, tier);

    const validation = validateSkill(skill);
    if (!validation.valid) {
      throw new Error(`Invalid skill: ${validation.errors.join(', ')}`);
    }

    return { skill, content };
  }

  // One rescan covers all uncertain neighbors. Do not notify listeners in
  // the middle of a revocation or let a single file read cancel this retry.
  private trackComparison(file: string, match: EntryMatch): EntryMatch {
    if (match instanceof Error && this.config.watchEnabled) {
      this.watchErrors.set(COMPARISON_RETRY, { source: file, reason: match.message, quota: false });
      this.retryErrors?.add(COMPARISON_RETRY);
    }
    return match;
  }

  private retireEntry(candidate: string, source: string): boolean {
    return this.trackComparison(candidate, compareEntry(candidate, source)) !== false;
  }

  private retireUnder(file: string, root: string): boolean {
    return this.trackComparison(file, compareSource(file, root)) !== false;
  }

  // The listed spelling will be checked again. A zero inode alone is no
  // reason to unload it first. A missing active file remains distinct.
  private stillListed(listed: string, active: string): boolean {
    const match = this.trackComparison(active, compareEntry(listed, active));
    return match === true || match === undefined;
  }

  // A fresh lookup can now refer to a replacement or fail to expand a
  // vanished short name. Retrieve the key and identity of the checked read.
  private candidateEntry(skill: Skill) {
    for (const entry of this.candidatesByName.get(skill.metadata.name) ?? []) {
      if (entry[1].skill === skill) return entry;
    }
    return undefined;
  }

  private registeredSource(skill: Skill): string {
    return this.candidateEntry(skill)?.[0] ?? sourceKey(skill.sourcePath);
  }

  // The parsed name can change, and the previous version can be a hidden
  // fallback. Revoke by source before notifying listeners or selecting a winner.
  private revokeSkillFile(file: string, keepName?: string, sharedManifest = false): void {
    const source = sourceKey(file);
    const identity = keepName === undefined ? fileIdentity(file) : undefined;
    this.revokeCandidates((candidate, skill, previousIdentity) => {
      if (skill.metadata.name === keepName) return false;
      if (skill.sourcePath === file || this.retireEntry(candidate, source)) return true;
      if (!identity || previousIdentity !== identity) return false;
      // A reassigned alias can still expose the same inode in a different
      // package. Check both live spellings, keeping support scripts local.
      return [candidate, skill.sourcePath].some(entry => fileIdentity(entry) === identity &&
        (sharedManifest || this.retireEntry(sourceKey(this.getFirewallScanTarget(entry)),
          sourceKey(this.getFirewallScanTarget(file)))));
    });
  }

  private revokeCandidates(matches: (key: string, skill: Skill, identity?: string) => boolean): void {
    const generation = this.loadGeneration;
    const revoked = new Map<Skill, string>();
    for (const [name, candidates] of this.candidatesByName) {
      if (generation !== this.loadGeneration) return;
      for (const [candidate, record] of candidates) {
        const revoke = matches(candidate, record.skill, record.identity);
        if (generation !== this.loadGeneration) return;
        if (!revoke) continue;
        candidates.delete(candidate);
        if (this.skills.get(name) === record.skill) revoked.set(record.skill, candidate);
      }
      if (!candidates.size) this.candidatesByName.delete(name);
    }
    // Unload listeners may synchronously install checked replacements.
    for (const [skill, key] of revoked) {
      if (generation !== this.loadGeneration) return;
      if (this.skills.get(skill.metadata.name) === skill) this.unloadRegistered(skill, key);
    }
  }

  /**
   * Register a skill
   */
  private registerSkill(skill: Skill, content: string | undefined, explicitOrigin?: SkillSourceOrigin): Skill | undefined {
    const generation = this.loadGeneration;
    // Automatic registration requires an allow verdict; review is not approval.
    // Also block any scan that did not read a regular file.
    // Applies scanSkillFile + scanSkillFirewall identically across all sources
    // (.codebuddy/skills, ~/.codebuddy/skills, .agents/skills, ~/.agents/skills, .claude/skills).
    // Only in-memory skills may omit the source. Never exempt a file by its spelling.
    if (content !== undefined || (skill.sourcePath && !skill.sourcePath.startsWith('legacy://'))) {
      try {
        if (content === undefined) throw new Error('Missing skill source');
        const firewallTarget = this.getFirewallScanTarget(skill.sourcePath);
        // A temporary exception in either check cannot erase the other's refusal.
        let readError: string | undefined;
        function check<T>(scan: () => T): T | undefined {
          try { return scan(); }
          catch (error) {
            if (!temporaryReadError(error)) throw error;
            readError = errorCode(error);
            return undefined;
          }
        }
        const report = check(() => scanSkillFirewall(firewallTarget, {
          manifest: { file: skill.sourcePath, content },
        }));
        const result = check(() => scanSkillFile(skill.sourcePath, false, content));
        const fileDenied = result && scanDeniesInstall(result);
        const findings = report?.findings ?? [];
        const unread = findings.some(f => f.pattern === 'special-file-not-read');
        if (!report || !result || report.verdict !== 'allow' || unread || fileDenied) {
          const fileLock = result?.findings.find(lockedFinding)?.readErrorCode;
          const packageLock = findings.find(lockedFinding)?.readErrorCode;
          const busy = readError ?? fileLock ?? packageLock;
          const refusedFile = fileDenied && (!fileLock || deniesWithoutLocks(skill.sourcePath, result.findings));
          const refusedPackage = report && report.verdict !== 'allow' &&
            (!packageLock || deniesWithoutLocks(firewallTarget, findings));
          if (busy && !refusedFile && !refusedPackage) {
            this.reportWatchError(skill.sourcePath, Object.assign(new Error(`Skill scan incomplete: ${busy}`), { code: busy }));
            return undefined;
          }
          const shared = refusedFile || deniesWithoutLocks(skill.sourcePath,
            findings.filter(f => sameEntry(sourceKey(f.file), sourceKey(skill.sourcePath))));
          this.clearFileIncidents(skill.sourcePath);
          this.revokeSkillFile(skill.sourcePath, undefined, shared);
          if (generation !== this.loadGeneration) return undefined;
          const detail = unread || !result?.textRead || !report
            ? 'the scanner did not read a regular file matching the parsed content'
            : report.summary;
          this.emit('skill:error', skill.sourcePath, new Error(
            `Skill blocked by security scanner: ${detail}`
          ));
          return undefined;
        }
        // Keep the final existence check even after two successful reads.
        // Unlike existsSync, stat distinguishes a locked file from a removal.
        if (!fs.statSync(skill.sourcePath).isFile()) throw new Error('Missing skill source');
      } catch (error) {
        if (temporaryReadError(error)) {
          this.reportWatchError(skill.sourcePath, error);
          return undefined;
        }
        this.clearFileIncidents(skill.sourcePath);
        this.revokeSkillFile(skill.sourcePath);
        if (generation !== this.loadGeneration) return undefined;
        this.emit('skill:error', skill.sourcePath, new Error(
          'Skill blocked by security scanner: the scanner did not read a regular file matching the parsed content'
        ));
        return undefined;
      }
    }

    const origin = explicitOrigin ?? this.inferSourceOrigin(skill.sourcePath, skill.tier);
    const priority = SKILL_SOURCE_PRIORITIES[origin];
    const identity = content === undefined ? undefined : fileIdentity(skill.sourcePath);
    const key = sourceKey(skill.sourcePath);
    if (content !== undefined) {
      this.clearFileIncidents(skill.sourcePath);
      this.revokeSkillFile(skill.sourcePath, skill.metadata.name);
      if (generation !== this.loadGeneration) return undefined;
    }
    let nameCandidates = this.candidatesByName.get(skill.metadata.name);
    if (!nameCandidates) {
      nameCandidates = new Map();
      this.candidatesByName.set(skill.metadata.name, nameCandidates);
    }
    const existing = this.skills.get(skill.metadata.name);
    // Discard ambiguous older spellings before installing the checked read.
    // No such record may remain available as a fallback.
    let previous = nameCandidates.get(key);
    let retireWinner: string | undefined;
    for (const [candidate, record] of nameCandidates) {
      if (candidate === key) continue;
      const match = this.trackComparison(candidate, compareEntry(candidate, key));
      if (match === false && record.skill.sourcePath !== skill.sourcePath) continue;
      if (record.skill === existing) {
        // Only a proven alias bypasses priority. Keep the winner and its
        // recorded priority until the new read actually wins.
        if (match === true) previous = record;
        retireWinner = candidate;
      } else {
        nameCandidates.delete(candidate);
      }
    }
    const sameSource = existing && previous?.skill === existing;
    // Compare the entire checked source, including YAML the parser omits.
    const unchanged = sameSource && content !== undefined && previous?.content === content && existing.tier === skill.tier;
    if (unchanged) {
      skill.enabled = existing.enabled;
      if (existing.sourcePath === skill.sourcePath) skill = existing;
    }
    nameCandidates.set(key, { skill, origin, priority, identity, content });

    const active = existing && !sameSource ? this.candidateEntry(existing) : undefined;
    if (active && !active[0].startsWith('legacy://') && this.sourceMissing(active[0])) {
      nameCandidates.delete(active[0]);
    } else if (existing && !sameSource) {
      // The active candidate is the single source of truth for its priority.
      const existingMeta = active?.[1];
      const existingOrigin =
        existingMeta?.origin ?? this.inferSourceOrigin(existing.sourcePath, existing.tier);
      const existingPriority =
        existingMeta?.priority ?? SKILL_SOURCE_PRIORITIES[existingOrigin];

      if (priority < existingPriority) {
        logger.info(
          `Duplicate skill "${skill.metadata.name}" ignored from lower-priority source (${origin} < ${existingOrigin})`,
          {
            skill: skill.metadata.name,
            winnerOrigin: existingOrigin,
            winnerPath: existing.sourcePath,
            ignoredOrigin: origin,
            ignoredPath: skill.sourcePath,
          }
        );
        return undefined;
      }

      logger.info(
        `Duplicate skill "${skill.metadata.name}" resolved by priority (${origin} overrides ${existingOrigin})`,
        {
          skill: skill.metadata.name,
          winnerOrigin: origin,
          winnerPath: skill.sourcePath,
          overriddenOrigin: existingOrigin,
          overriddenPath: existing.sourcePath,
        }
      );
    }
    if (generation !== this.loadGeneration) return undefined;
    if (retireWinner !== undefined) nameCandidates.delete(retireWinner);
    if (existing && existing.tier !== skill.tier) {
      this.skillsByTier.get(existing.tier)?.delete(skill.metadata.name);
    }

    // Add to main map (overwrites lower priority)
    this.skills.set(skill.metadata.name, skill);
    this.skillsByTier.get(skill.tier)?.set(skill.metadata.name, skill);

    if (!unchanged) this.emit('skill:loaded', skill);
    return skill;
  }

  /**
   * Load and register one generated skill immediately, even when its active
   * workspace differs from the process cwd used by the default registry.
   */
  async registerSkillFile(filePath: string, tier: SkillTier = 'workspace'): Promise<Skill> {
    const generation = this.loadGeneration;
    const { skill, content } = await this.loadSkillFile(filePath, tier);
    if (generation !== this.loadGeneration) throw new StaleSkillReadError();
    return this.registerSkill(skill, content) ?? skill;
  }

  /**
   * Synchronous twin of registerSkillFile for callers that immediately go on
   * to move/remove the skill directory (the self-improvement mutator): no
   * read handle is left pending on the event loop, which on Windows would make
   * the subsequent directory rename fail with EPERM.
   */
  registerSkillFileSync(filePath: string, tier: SkillTier = 'workspace'): Skill {
    return this.registerFileSync(filePath, tier);
  }

  // The uncached reconciliation must not block the event loop on a FIFO,
  // even when a regular manifest was replaced between listing and opening.
  private readManifestSync(file: string): string {
    if (!fs.statSync(file).isFile()) throw new Error('Expected a regular skill file');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('Expected a regular skill file');
      return fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  private registerFileSync(filePath: string, tier: SkillTier, origin?: SkillSourceOrigin): Skill {
    const content = origin === undefined ? fs.readFileSync(filePath, 'utf-8') : this.readManifestSync(filePath);
    const skill = parseSkillFile(content, filePath, tier);
    const validation = validateSkill(skill);
    if (!validation.valid) {
      throw new Error(`Invalid skill: ${validation.errors.join(', ')}`);
    }
    return this.registerSkill(skill, content, origin) ?? skill;
  }

  // ==========================================================================
  // Retrieval
  // ==========================================================================

  /**
   * Get a skill by name
   */
  get(name: string): Skill | undefined {
    this.maybeOnDemandRescan();
    return this.skills.get(name);
  }

  /**
   * List all skills
   */
  list(options?: { tier?: SkillTier; tags?: string[]; enabled?: boolean }): Skill[] {
    this.maybeOnDemandRescan();
    let skills = Array.from(this.skills.values());

    let disabledSkills = new Set<string>();
    try {
      disabledSkills = new Set(
        getSkillsHub()
          .list()
          .filter((s) => s.enabled === false)
          .map((s) => s.name)
      );
    } catch {
      // Ignored
    }

    if (options?.tier) {
      skills = skills.filter(s => s.tier === options.tier);
    }

    if (options?.tags && options.tags.length > 0) {
      skills = skills.filter(s =>
        s.metadata.tags?.some(t => options.tags!.includes(t))
      );
    }

    if (options?.enabled !== undefined) {
      skills = skills.filter(s => {
        const isHubEnabled = !disabledSkills.has(s.metadata.name);
        const isSkillEnabled = s.enabled !== false;
        const finalEnabled = isHubEnabled && isSkillEnabled;
        return finalEnabled === options.enabled;
      });
    }

    return skills;
  }

  /**
   * Get skill count
   */
  get count(): number {
    this.maybeOnDemandRescan();
    return this.skills.size;
  }

  /**
   * Get all tags
   */
  getTags(): string[] {
    const tags = new Set<string>();
    for (const skill of this.skills.values()) {
      if (skill.metadata.tags) {
        for (const tag of skill.metadata.tags) {
          tags.add(tag);
        }
      }
    }
    return Array.from(tags).sort();
  }

  // ==========================================================================
  // Matching
  // ==========================================================================

  /**
   * Find skills matching a query
   */
  search(options: SkillSearchOptions): SkillMatch[] {
    this.maybeOnDemandRescan();
    const matches: SkillMatch[] = [];
    const query = options.query.toLowerCase();
    const queryWords = query.split(/\s+/);

    let disabledSkills = new Set<string>();
    try {
      disabledSkills = new Set(
        getSkillsHub()
          .list()
          .filter((s) => s.enabled === false)
          .map((s) => s.name)
      );
    } catch {
      // Ignored
    }

    for (const skill of this.skills.values()) {
      if (disabledSkills.has(skill.metadata.name) && !options.includeDisabled) {
        continue;
      }

      if (!skill.enabled && !options.includeDisabled) {
        continue;
      }

      if (options.tier && skill.tier !== options.tier) {
        continue;
      }

      if (options.tags && options.tags.length > 0) {
        if (!skill.metadata.tags?.some(t => options.tags!.includes(t))) {
          continue;
        }
      }

      const match = this.scoreSkill(skill, query, queryWords);

      if (match.confidence >= (options.minConfidence || 0.1)) {
        matches.push(match);
      }
    }

    // Sort by confidence descending
    matches.sort((a, b) => b.confidence - a.confidence);

    // Apply limit
    if (options.limit) {
      return matches.slice(0, options.limit);
    }

    return matches;
  }

  /**
   * Score a skill against a query
   */
  private scoreSkill(skill: Skill, query: string, queryWords: string[]): SkillMatch {
    let score = 0;
    const matchedTriggers: string[] = [];
    const matchedTags: string[] = [];
    const reasons: string[] = [];

    // Filter out stop words and short words for partial matching
    const significantWords = queryWords.filter(w => w.length >= 3);

    // Check name — exact substring match in name
    const nameLower = skill.metadata.name.toLowerCase();
    if (nameLower.includes(query)) {
      score += 0.6;
      reasons.push('name match');
    } else {
      // Check if significant query words appear in the skill name
      const nameWordMatches = significantWords.filter(w => nameLower.includes(w)).length;
      if (nameWordMatches > 0) {
        score += 0.3 * (nameWordMatches / Math.max(significantWords.length, 1));
        reasons.push('name word match');
      }
    }

    // Check description
    const descLower = skill.metadata.description.toLowerCase();
    if (descLower.includes(query)) {
      score += 0.3;
      reasons.push('description match');
    } else if (significantWords.length > 0) {
      // Partial word matches (only significant words)
      const wordMatches = significantWords.filter(w => descLower.includes(w)).length;
      if (wordMatches > 0) {
        score += 0.15 * (wordMatches / significantWords.length);
        reasons.push('partial description match');
      }
    }

    // Check tags — require exact tag match or significant word match
    if (skill.metadata.tags) {
      let tagScore = 0;
      for (const tag of skill.metadata.tags) {
        const tagLower = tag.toLowerCase().trim();
        // Exact tag match with a significant query word
        if (significantWords.some(w => tagLower === w || tagLower.includes(w) && w.length >= 4)) {
          tagScore += 0.1;
          matchedTags.push(tag);
        }
      }
      // Cap tag score to avoid skills with many tags winning
      score += Math.min(tagScore, 0.2);
      if (matchedTags.length > 0) {
        reasons.push('tag match');
      }
    }

    // Check triggers (Standard metadata) — query must contain trigger, not reverse
    if (skill.metadata.nativeEngine?.triggers) {
      for (const trigger of skill.metadata.nativeEngine.triggers) {
        const triggerLower = trigger.toLowerCase();
        if (query.includes(triggerLower)) {
          score += 0.4;
          matchedTriggers.push(trigger);
        } else {
          // Check word overlap for multi-word triggers
          const triggerWords = triggerLower.split(/\s+/).filter(w => w.length >= 3);
          const overlap = triggerWords.filter(tw => significantWords.includes(tw)).length;
          if (triggerWords.length > 0 && overlap >= Math.ceil(triggerWords.length * 0.6)) {
            score += 0.25 * (overlap / triggerWords.length);
            matchedTriggers.push(trigger);
          }
        }
      }
      if (matchedTriggers.length > 0) {
        reasons.push('trigger match');
      }
    }

    // Check examples — query must contain example or high word overlap
    if (skill.content.examples) {
      for (const example of skill.content.examples) {
        const exampleLower = example.request.toLowerCase();
        if (query.includes(exampleLower) || exampleLower.includes(query)) {
          score += 0.35;
          reasons.push('example match');
          break;
        }
        // Word overlap with examples
        const exampleWords = exampleLower.split(/\s+/).filter(w => w.length >= 3);
        const overlap = exampleWords.filter(ew => significantWords.includes(ew)).length;
        if (exampleWords.length > 0 && overlap >= Math.ceil(exampleWords.length * 0.5)) {
          score += 0.2 * (overlap / exampleWords.length);
          reasons.push('example word match');
          break;
        }
      }
    }

    // Apply priority boost
    if (skill.metadata.nativeEngine?.priority) {
      score *= 1 + (skill.metadata.nativeEngine.priority / 100);
    }

    // Normalize to 0-1
    const confidence = Math.min(1, score);

    return {
      skill,
      confidence,
      reason: reasons.join(', ') || 'no match',
      matchedTriggers,
      matchedTags,
    };
  }

  /**
   * Find the best matching skill for a request
   */
  findBestMatch(request: string): SkillMatch | null {
    const matches = this.search({
      query: request,
      limit: 1,
      minConfidence: 0.15,
    });

    return matches[0] ?? null;
  }

  // ==========================================================================
  // Unified Skill Access
  // ==========================================================================

  /**
   * Register a legacy JSON-based skill by converting it to SKILL.md format.
   * The skill is stored internally as a SKILL.md Skill after conversion
   * from the legacy adapter.
   *
   * @param legacySkill - A legacy skill object (from SkillManager or SkillLoader)
   * @param tier - The tier to register under (defaults to 'workspace')
   */
  registerLegacySkill(legacySkill: LegacySkill, tier: SkillTier = 'workspace'): void {
    // Convert to SKILL.md Skill format for internal storage
    const skill: Skill = {
      metadata: {
        name: legacySkill.name,
        description: legacySkill.description || '',
        tags: legacySkill.triggers ? legacySkill.triggers.slice(0, 10) : undefined,
        requires: legacySkill.tools ? { tools: legacySkill.tools } : undefined,
        nativeEngine: {
          priority: legacySkill.priority,
          triggers: legacySkill.triggers ? [...legacySkill.triggers] : undefined,
        },
      },
      content: {
        description: legacySkill.systemPrompt || '',
        rawMarkdown: legacySkill.systemPrompt || '',
      },
      sourcePath: 'legacy://' + legacySkill.name,
      tier,
      loadedAt: new Date(),
      enabled: true,
    };

    this.registerSkill(skill, undefined);
  }

  /**
   * Get all skills as UnifiedSkill format.
   * Converts all registered SKILL.md skills to the unified format.
   *
   * @returns An array of UnifiedSkill objects
   */
  getAllUnified(): UnifiedSkill[] {
    this.maybeOnDemandRescan();
    const unified: UnifiedSkill[] = [];

    let disabledSkills = new Set<string>();
    try {
      disabledSkills = new Set(
        getSkillsHub()
          .list()
          .filter((s) => s.enabled === false)
          .map((s) => s.name)
      );
    } catch {
      // Ignored
    }

    for (const skill of this.skills.values()) {
      const uSkill = skillMdToUnified(skill);
      const isHubEnabled = !disabledSkills.has(skill.metadata.name);
      const isSkillEnabled = skill.enabled !== false;
      uSkill.enabled = isHubEnabled && isSkillEnabled;
      unified.push(uSkill);
    }

    return unified;
  }

  // ==========================================================================
  // Management
  // ==========================================================================

  /**
   * Enable a skill
   */
  enable(name: string): boolean {
    const skill = this.skills.get(name);
    if (skill) {
      skill.enabled = true;
      return true;
    }
    return false;
  }

  /**
   * Disable a skill
   */
  disable(name: string): boolean {
    const skill = this.skills.get(name);
    if (skill) {
      skill.enabled = false;
      return true;
    }
    return false;
  }

  /**
   * Reload a specific skill
   */
  async reload(name: string): Promise<boolean> {
    const skill = this.skills.get(name);
    if (!skill) {
      return false;
    }

    const generation = this.loadGeneration;
    const file = this.registeredSource(skill);
    try {
      const { skill: reloaded, content } = await this.loadSkillFile(file, skill.tier);
      if (generation !== this.loadGeneration) return false;
      return this.registerSkill(reloaded, content) !== undefined;
    } catch (error) {
      if (generation !== this.loadGeneration) return false;
      if (temporaryReadError(error)) this.reportWatchError(file, error, name);
      else {
        this.clearFileIncidents(file);
        if (!this.isEnoent(error)) this.emit('skill:error', name, asError(error));
        else if (this.sourceMissing(file)) this.revokeSkillFile(file);
      }
      return false;
    }
  }

  /**
   * Reload all skills
   */
  reloadAll(): Promise<void> {
    // An explicit refresh after a write always needs a new disk read.
    return this.startLoad();
  }

  /**
   * Unload a skill
   */
  unload(name: string): boolean {
    const skill = this.skills.get(name);
    if (!skill) {
      return false;
    }

    return this.unloadRegistered(skill, this.registeredSource(skill));
  }

  // Batch revocation has already removed the active entry from the candidate map.
  private unloadRegistered(skill: Skill, source: string): boolean {
    const name = skill.metadata.name;
    this.skills.delete(name);
    this.skillsByTier.get(skill.tier)?.delete(name);

    const nameCandidates = this.candidatesByName.get(name);
    if (nameCandidates) {
      let bestFallback: { skill: Skill; origin: SkillSourceOrigin; priority: number } | undefined;
      for (const [candidatePath, candidate] of [...nameCandidates.entries()]) {
        // A fallback must still be reachable under its checked key, and
        // its public source path must not have moved to another package.
        const exists =
          !candidatePath ||
          candidatePath.startsWith('legacy://') ||
          (fs.existsSync(candidatePath) && (candidatePath === candidate.skill.sourcePath ||
            (fs.existsSync(candidate.skill.sourcePath) && sameEntry(candidatePath, sourceKey(candidate.skill.sourcePath)))));
        if (candidate.skill === skill || !exists || this.retireEntry(candidatePath, source)) {
          nameCandidates.delete(candidatePath);
          continue;
        }
        if (!bestFallback || candidate.priority >= bestFallback.priority) {
          bestFallback = candidate;
        }
      }
      if (bestFallback) {
        this.skills.set(name, bestFallback.skill);
        this.skillsByTier.get(bestFallback.skill.tier)?.set(name, bestFallback.skill);
      } else if (nameCandidates.size === 0) {
        this.candidatesByName.delete(name);
      }
    }

    this.emit('skill:unloaded', name);
    return true;
  }

  // ==========================================================================
  // File Watching
  // ==========================================================================

  /**
   * Start watching skill directories
   */
  private startWatching(refreshFiles = true): void {
    if (this.watchingPauses > 0) {
      this.resumeWatchingAfterPause = true;
      return;
    }

    const generation = this.loadGeneration;
    for (const { tier, dirPath } of this.getWatchedSources()) {
      if (generation !== this.loadGeneration) return;
      const resolved = this.resolvePath(dirPath);
      if (this.isDirectory(resolved)) this.watchRoot(tier, resolved, refreshFiles);
    }
  }

  private watchRoot(tier: SkillTier, root: string, refreshFiles: boolean): void {
    const generation = this.loadGeneration;
    this.rememberWatchRoot(tier, root);
    if (generation !== this.loadGeneration) return;
    if (this.watchDirectory(tier, root, root, true)) {
      this.missingWatchRoots.delete(root);
      this.refreshChildWatchers(tier, root, refreshFiles);
    }
  }

  private watcherKey(tier: SkillTier, directory: string): string {
    return `${tier}:${directory}`;
  }

  /**
   * Watch exactly one directory. Recursive fs.watch is intentionally avoided:
   * Node's Linux recursive watcher can throw outside our callback when a newly
   * discovered child disappears before its internal scandir runs.
   */
  private watchDirectory(
    tier: SkillTier,
    rootPath: string,
    directory: string,
    isRoot: boolean
  ): boolean {
    const key = this.watcherKey(tier, directory);
    if (this.watchers.has(key)) {
      return true;
    }

    // A closed handle can still deliver a queued event after a new load.
    const generation = this.loadGeneration;
    try {
      const watcher = this.watchFn(directory, { recursive: false }, (event, filename) => {
        if (generation !== this.loadGeneration) return;
        if (!this.loaded) {
          this.changedDuringLoad = true;
          return;
        }
        if (isRoot) {
          this.handleRootWatchEvent(tier, rootPath, event, filename);
        } else {
          this.handleChildWatchEvent(tier, rootPath, directory, event, filename);
        }
      });

      watcher.on('error', error => {
        if (generation !== this.loadGeneration) return;
        this.handleDirectoryWatchError(tier, directory, isRoot, error);
      });

      this.watchers.set(key, watcher);
      return true;
    } catch (error) {
      this.handleDirectoryWatchError(tier, directory, isRoot, error);
      return false;
    }
  }

  private directoryDisappeared(directory: string, error: unknown): boolean {
    if (errorCode(error) !== 'EPERM') return this.isEnoent(error);
    // Windows may close a watcher before the parent reports a removal.
    // existsSync also returns false for access errors, which must be reported.
    try {
      fs.statSync(directory);
      return false;
    } catch (statError) {
      return this.isEnoent(statError);
    }
  }

  private handleDirectoryWatchError(
    tier: SkillTier, directory: string, isRoot: boolean, error: unknown
  ): void {
    this.closeWatcher(this.watcherKey(tier, directory));
    if (isRoot) this.removeChildWatchers(tier, directory);
    if (this.directoryDisappeared(directory, error)) {
      if (isRoot && this.knownWatchRoots.has(this.watcherKey(tier, directory))) this.missingWatchRoots.add(directory);
      this.unloadSkillsUnder(directory, tier);
      return;
    }
    this.reportWatchError(directory, error);
  }

  private handleRootWatchEvent(
    tier: SkillTier,
    rootPath: string,
    event: string,
    filename: string | Buffer | null
  ): void {
    if (!this.loaded || this.watchingPauses > 0) return;

    const generation = this.loadGeneration;
    const name = filename?.toString();
    if (name && path.basename(name) === name) {
      const changedPath = path.join(rootPath, name);
      if (this.isSkillFilename(name)) {
        this.queueFileChange(tier, changedPath, event);
      } else if (event === 'rename') {
        const childKey = this.watcherKey(tier, changedPath);
        if (this.watchers.has(childKey) && this.isDirectory(changedPath) !== undefined) {
          this.closeWatcher(childKey);
          this.unloadSkillsUnder(changedPath, tier);
        }
      }
    }

    if (generation === this.loadGeneration) this.refreshChildWatchers(tier, rootPath);
  }

  private handleChildWatchEvent(
    tier: SkillTier,
    rootPath: string,
    directory: string,
    event: string,
    filename: string | Buffer | null
  ): void {
    if (!this.loaded || this.watchingPauses > 0) return;

    const generation = this.loadGeneration;
    const present = this.isDirectory(directory);
    if (present === undefined) return;
    if (!present) {
      this.closeWatcher(this.watcherKey(tier, directory));
      this.unloadSkillsUnder(directory, tier);
      if (generation === this.loadGeneration) this.refreshChildWatchers(tier, rootPath);
      return;
    }

    const name = filename?.toString();
    if (name && path.basename(name) === name && this.isSkillFilename(name)) {
      this.queueFileChange(tier, path.join(directory, name), event);
    } else if (!name) {
      this.refreshSkillFilesInChild(tier, directory);
    }
  }

  /**
   * Keep one non-recursive watcher for every first-level skill directory.
   * Every filesystem lookup is guarded because a directory may disappear at
   * any point between readdir, watch, and the first callback.
   */
  private refreshChildWatchers(tier: SkillTier, rootPath: string, refreshFiles = true): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootPath, { withFileTypes: true });
    } catch (error) {
      if (this.directoryDisappeared(rootPath, error)) {
        this.missingWatchRoots.add(rootPath);
        this.closeWatcher(this.watcherKey(tier, rootPath));
        this.removeChildWatchers(tier, rootPath);
        this.unloadSkillsUnder(rootPath, tier);
      } else {
        this.reportWatchError(rootPath, error);
      }
      return;
    }

    // A synchronous error or unload listener can itself stop or restart loading.
    const generation = this.loadGeneration;
    const rootKey = this.watcherKey(tier, rootPath);
    const childKeyPrefix = `${rootKey}${path.sep}`;
    const childDirectories = new Set(
      entries
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(rootPath, entry.name))
    );

    for (const key of Array.from(this.watchers.keys())) {
      if (generation !== this.loadGeneration) return;
      if (!key.startsWith(childKeyPrefix)) continue;

      const directory = key.slice(`${tier}:`.length);
      if (!childDirectories.has(directory)) {
        this.closeWatcher(key);
        this.unloadSkillsUnder(directory, tier);
      }
    }

    for (const directory of childDirectories) {
      if (generation !== this.loadGeneration) return;
      const key = this.watcherKey(tier, directory);
      if (this.watchers.has(key)) continue;
      const watching = this.watchDirectory(tier, rootPath, directory, false);
      if (generation !== this.loadGeneration) return;
      // A refused observer must still pick up SKILL.md that already exists.
      if (refreshFiles && (watching || this.isDirectory(directory))) {
        this.refreshSkillFilesInChild(tier, directory);
      }
    }
  }

  private refreshSkillFilesInChild(tier: SkillTier, directory: string): void {
    const generation = this.loadGeneration;
    const files = this.childManifests(directory);
    if (!files) return;
    const parent = this.watchedDirectoryKey(tier, directory);
    const listed = files.map(sourceKey);
    if (generation !== this.loadGeneration) return;
    this.revokeCandidates((file, skill) => skill.tier === tier &&
      path.basename(file).toLowerCase() === 'skill.md' && this.retireEntry(path.dirname(file), parent) &&
      !listed.some(entry => this.stillListed(entry, file)));
    if (generation !== this.loadGeneration) return;
    for (const file of distinctFiles(files)) this.queueFileChange(tier, file, 'rename');
  }

  private queueFileChange(tier: SkillTier, filePath: string, event: string): void {
    const generation = this.loadGeneration;
    void this.handleFileChange(tier, filePath, event).catch(error => {
      if (generation === this.loadGeneration) this.reportWatchError(filePath, error);
    });
  }

  private isSkillFilename(filename: string): boolean {
    const lower = filename.toLowerCase();
    return lower === 'skill.md' || lower.endsWith('.skill.md');
  }

  // An inaccessible winner must not be displaced by a lower tier during a rescan.
  private sourceMissing(file: string, deferred?: Map<string, unknown>): boolean {
    try {
      fs.statSync(file);
      return false;
    } catch (error) {
      if (this.isEnoent(error)) return true;
      if (deferred) deferred.set(file, error);
      else this.reportWatchError(file, error);
      return false;
    }
  }

  private isDirectory(directory: string): boolean | undefined {
    try {
      return fs.statSync(directory).isDirectory();
    } catch (error) {
      if (this.directoryDisappeared(directory, error)) return false;
      this.reportWatchError(directory, error);
      return undefined;
    }
  }

  // Watchers cover roots and their immediate children. A lost short root
  // may already expand to a neighbor by the time the event is delivered.
  private watchedDirectoryKey(tier: SkillTier, directory: string): string {
    const root = this.knownWatchRoots.get(this.watcherKey(tier, directory))?.current;
    if (root !== undefined) return root;
    const parent = this.knownWatchRoots.get(this.watcherKey(tier, path.dirname(directory)))?.current;
    return parent === undefined ? sourceKey(directory) : path.join(parent, path.basename(directory));
  }

  private unloadSkillsUnder(directory: string, tier: SkillTier): void {
    const generation = this.loadGeneration;
    const root = this.watchedDirectoryKey(tier, directory);
    this.revokeCandidates((key, skill) => skill.tier === tier && !key.startsWith('legacy://') && (
      exactPath(path.resolve(skill.sourcePath)).inside(directory) || this.retireUnder(key, root)
    ));
    if (generation !== this.loadGeneration) return;
    // A lost child can be the only event for a late expansion.
    const parent = this.knownWatchRoots.get(this.watcherKey(tier, path.dirname(directory)));
    if (parent?.former.size) this.recheckFormerRoots(tier, parent.former);
  }

  private removeChildWatchers(tier: SkillTier, rootPath: string): void {
    const prefix = `${this.watcherKey(tier, rootPath)}${path.sep}`;
    for (const key of Array.from(this.watchers.keys())) {
      if (key.startsWith(prefix)) {
        this.closeWatcher(key);
      }
    }
  }

  private closeWatcher(key: string): void {
    const watcher = this.watchers.get(key);
    if (!watcher) return;

    this.watchers.delete(key);
    trackWatcherClose(watcher);
    try {
      watcher.close();
    } catch {
      // The watcher may already be closed after an error event.
    }
  }

  private isEnoent(error: unknown): boolean {
    return errorCode(error) === 'ENOENT';
  }

  getWatchHealth(): SkillWatchHealth {
    // Prefer a failure requiring attention over a watcher quota.
    let reason: string | null = null;
    for (const incident of this.watchErrors.values()) {
      if (reason === null || !incident.quota) reason = incident.reason;
      if (!incident.quota) break;
    }
    return { watcherCount: this.watchers.size, degraded: reason !== null, reason };
  }

  private maybeOnDemandRescan(): void {
    if (!this.loaded || !this.config.watchEnabled || this.retryErrors ||
        (!this.watchErrors.size && !this.missingWatchRoots.size &&
         ![...this.knownWatchRoots.values()].some(root => root.former.size))) {
      return;
    }

    const now = Date.now();
    if (now - this.lastOnDemandRescanAt < ON_DEMAND_RESCAN_MIN_MS) {
      return;
    }
    this.lastOnDemandRescanAt = now;

    this.retryErrors = new Set();
    try {
      if (!this.watchErrors.size &&
          ![...this.missingWatchRoots].some(root => this.isDirectory(root))) {
        // Former roots no longer have a watcher. Poll only their candidates,
        // without rescanning healthy tiers on every retry interval.
        const generation = this.loadGeneration;
        for (const { tier, former } of this.knownWatchRoots.values()) {
          if (generation !== this.loadGeneration) return;
          if (former.size) this.recheckFormerRoots(tier, former);
        }
        return;
      }
      // A recovered observer only sees future events. Reconcile missed changes.
      if (this.watchingPauses === 0) this.startWatching(false);
      this.rescanWatchedTiersSync();
    } finally {
      // Re-arm notifications only for failures that have actually cleared.
      if (!this.watchingPauses) {
        for (const id of this.watchErrors.keys()) {
          if (!this.retryErrors.has(id)) this.watchErrors.delete(id);
        }
      }
      this.retryErrors = undefined;
    }
  }

  private rescanWatchedTiersSync(fullLoad = false): void {
    const generation = this.loadGeneration;
    const sources = fullLoad ? this.getOrderedSources() : this.getWatchedSources();
    const initialCount = sources.length;
    for (const [index, source] of sources.entries()) {
      const { tier, dirPath, origin } = source;
      if (!dirPath) continue;
      if (generation !== this.loadGeneration) return;
      const resolved = this.resolvePath(dirPath);
      const unread = new Set<string>();
      let files: string[];
      try {
        if (fullLoad && fs.existsSync(resolved)) this.observeLoadedRoot(tier, resolved);
        if (generation !== this.loadGeneration) return;
        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        if (!fullLoad) this.rememberWatchRoot(tier, resolved);
        if (generation !== this.loadGeneration) return;
        files = this.collectSkillFiles(resolved, entries, unread);
      } catch (error) {
        if (fullLoad) {
          if (!this.isEnoent(error)) throw error;
          // A listener in a later tier may create this root. Revisit only
          // skipped roots, once, without restarting the whole load.
          if (tier !== 'bundled' && index < initialCount) sources.push(source);
          continue;
        }
        // No rememberWatchRoot on a failed listing. Former registrations
        // still need their own checks even when the current root is offline.
        const watched = this.knownWatchRoots.get(this.watcherKey(tier, resolved));
        if (watched?.former.size) this.recheckFormerRoots(tier, watched.former);
        if (generation !== this.loadGeneration) return;
        // Failure to list a directory does not invalidate its watch handle.
        if (this.directoryDisappeared(resolved, error)) this.handleDirectoryWatchError(tier, resolved, true, error);
        else this.reportWatchError(resolved, error);
        continue;
      }

      // Reconcile each readable root independently. A name from another
      // tier is not evidence that this file still exists.
      const seen = new Map<string, string>();
      for (const file of files) {
        if (generation !== this.loadGeneration) return;
        try {
          this.registerFileSync(file, tier, fullLoad ? origin : undefined);
          seen.set(sourceKey(file), file);
        } catch (error) {
          if (generation !== this.loadGeneration) return;
          if (temporaryReadError(error)) {
            seen.set(sourceKey(file), file);
            this.reportWatchError(file, error);
          } else if (!this.isEnoent(error)) {
            this.emit('skill:error', file, asError(error));
          }
        }
      }
      if (fullLoad) continue;
      const root = sourceKey(resolved);
      for (const skill of Array.from(this.skillsByTier.get(tier)?.values() ?? [])) {
        if (generation !== this.loadGeneration) return;
        const entry = this.candidateEntry(skill);
        const file = entry?.[0] ?? sourceKey(skill.sourcePath);
        if (!this.retireUnder(file, root) || seen.has(file) ||
            [...unread].some(dir => sameEntry(dir, path.dirname(file)))) continue;
        // A scanner lock is reported inside registerSkill without throwing.
        // A locked rename needs a stable identity within the same package.
        const identity = entry?.[1].identity;
        const spellings = [file, sourceKey(skill.sourcePath)];
        if (identity && [...seen].some(([other, listed]) =>
            spellings.some(current => restrictionPath(other).same(current)) &&
            fileIdentity(listed) === identity && sameEntry(path.dirname(other), path.dirname(file)))) continue;
        this.unload(skill.metadata.name);
      }
    }
  }

  // A definite outcome (including refusal or removal) ends a transient read incident.
  private clearFileIncidents(file: string): void {
    const source = sourceKey(file);
    for (const [id, incident] of this.watchErrors) {
      if (id === COMPARISON_RETRY) continue;
      const match = compareEntry(incident.source, source);
      if (match === true || match === 'missing' ||
          (match === undefined && sameNativeFile(incident.source, source))) this.watchErrors.delete(id);
    }
  }

  private reportWatchError(targetPath: string, error: unknown, subject = targetPath): void {
    if (this.isEnoent(error)) return;

    const failure = asError(error);
    if (this.config.watchEnabled) {
      const code = errorCode(error);
      const source = sourceKey(targetPath);
      const suffix = code ?? failure.message;
      let key = `${source}:${suffix}`;
      for (const [id, incident] of this.watchErrors) {
        if (id === `${incident.source}:${suffix}` && sameEntry(incident.source, source)) {
          key = id;
          break;
        }
      }
      this.retryErrors?.add(key);
      const previous = this.watchErrors.get(key);
      if (previous) {
        if (!previous.quota) previous.reason = failure.message;
        return;
      }
      // Quota exhaustion needs no user action. Keep it out of the chat banner.
      const quota = code !== undefined && WATCH_RESOURCE_ERROR_CODES.has(code);
      const reason = quota ? `${code}: ${watchResourceHint()}` : failure.message;
      const log = !quota || ![...this.watchErrors.values()].some(incident => incident.quota);
      this.watchErrors.set(key, { source, reason, quota });
      if (log) {
        logger[quota ? 'debug' : 'warn'](
          'Skill directory watching unavailable; falling back to on-demand rescan',
          { directory: targetPath, code, reason }
        );
      }
    }
    this.emit('skill:error', subject, failure);
  }

  /**
   * Handle file change event
   */
  private async handleFileChange(
    tier: SkillTier,
    filePath: string,
    event: string
  ): Promise<void> {
    if (event !== 'rename' && event !== 'change') return;
    const generation = this.loadGeneration;
    try {
      await this.registerSkillFile(filePath, tier);
    } catch (error) {
      if (generation !== this.loadGeneration) return;
      if (temporaryReadError(error)) this.reportWatchError(filePath, error);
      else {
        this.clearFileIncidents(filePath);
        if (event === 'rename' || (this.isEnoent(error) && this.sourceMissing(filePath))) {
          this.revokeSkillFile(filePath);
        }
        if (generation !== this.loadGeneration) return;
        if (!this.isEnoent(error)) this.emit('skill:error', filePath, asError(error));
      }
    }
  }

  /** Suspend handles during removal; restore only a previously active watcher set. */
  pauseWatching(): () => void {
    if (this.watchingPauses === 0) this.resumeWatchingAfterPause = this.watchers.size > 0;
    this.watchingPauses++;
    this.stopWatching();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.watchingPauses--;
      if (this.watchingPauses === 0 && this.resumeWatchingAfterPause && this.loaded) {
        // Removal events were deliberately missed while handles were closed.
        for (const skill of [...this.skills.values()]) {
          if (this.sourceMissing(this.registeredSource(skill))) this.unload(skill.metadata.name);
        }
        this.startWatching();
      }
    };
  }

  /**
   * Stop watching
   */
  stopWatching(): void {
    for (const key of Array.from(this.watchers.keys())) {
      this.closeWatcher(key);
    }
  }

  // ==========================================================================
  // Utilities
  // ==========================================================================

  /**
   * Resolve path with home directory expansion
   */
  private resolvePath(p: string): string {
    if (p.startsWith('~')) {
      return path.resolve(path.join(os.homedir(), p.slice(1)));
    }
    return path.resolve(p);
  }

  /**
   * Format skills as a list for display
   */
  formatList(): string {
    const lines: string[] = ['Skills Registry:', ''];

    const byTier: Record<SkillTier, Skill[]> = {
      workspace: [],
      managed: [],
      bundled: [],
    };

    for (const skill of this.skills.values()) {
      byTier[skill.tier].push(skill);
    }

    for (const tier of ['workspace', 'managed', 'bundled'] as SkillTier[]) {
      const skills = byTier[tier];
      if (skills.length === 0) continue;

      lines.push(`[${tier.toUpperCase()}] (${skills.length})`);
      for (const skill of skills) {
        const status = skill.enabled ? '✓' : '✗';
        const tags = skill.metadata.tags?.join(', ') || '';
        lines.push(`  ${status} ${skill.metadata.name} - ${skill.metadata.description}`);
        if (tags) {
          lines.push(`      Tags: ${tags}`);
        }
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Shutdown registry
   */
  shutdown(): void {
    this.loadGeneration++;
    this.pendingLoad?.reject(new SkillRegistryShutdownError());
    this.pendingLoad = undefined;
    this.changedDuringLoad = false;
    this.stopWatching();
    this.skills.clear();
    this.candidatesByName.clear();
    this.watchErrors.clear();
    for (const tierMap of this.skillsByTier.values()) tierMap.clear();
    this.knownWatchRoots.clear();
    this.missingWatchRoots.clear();
    this.loaded = false;
  }
}

// ============================================================================
// Singleton
// ============================================================================

let registryInstance: SkillRegistry | null = null;

export function getSkillRegistry(config?: Partial<SkillRegistryConfig>): SkillRegistry {
  if (!registryInstance) {
    registryInstance = new SkillRegistry(config);
  }
  return registryInstance;
}

bindSkillRegistryWatch({
  pause: () => registryInstance?.pauseWatching() ?? (() => {}),
  pending: pendingWatcherCloses,
});

export function resetSkillRegistry(): void {
  if (registryInstance) {
    registryInstance.shutdown();
  }
  registryInstance = null;
}

export default SkillRegistry;
