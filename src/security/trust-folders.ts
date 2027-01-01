/**
 * Trust Folder Manager
 *
 * Manages a set of trusted directories. Tools that modify files or execute
 * commands are restricted to trusted directories only when trust enforcement
 * is enabled. Certain dangerous directories are always blocked.
 *
 * @module security
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { logger } from '../utils/logger.js';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { getHomeCredentialRoots } from './secret-files.js';
import { exactPath, restrictionPath } from './path-comparison.js';
import { canonicalViaExistingAncestor, realPathOf } from './protected-project-paths.js';

const CONFIG_DIR = path.join(os.homedir(), '.codebuddy');
const TRUST_FILE = path.join(CONFIG_DIR, 'trusted-folders.json');

/**
 * The agent's own managed skills directory (`~/.codebuddy/skills`).
 *
 * This holds SKILL.md definitions and their helper scripts that the agent
 * legitimately needs to read in order to follow its own skill instructions.
 * It is intentionally NOT the whole `~/.codebuddy` config dir — that dir also
 * stores credentials (`codex-auth.json`, `credentials.enc`, `fleet.env`,
 * `auth/`, …), so a read-allow must stay scoped to `skills/` only and must
 * never grant write access.
 */
const SKILLS_READ_DIR = path.join(CONFIG_DIR, 'skills');

/**
 * Directories that can never be trusted (too dangerous).
 */
const ALWAYS_BLOCKED: string[] = [
  '/',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/var',
  '/tmp',
  '/root',
  os.homedir(),
  path.join(os.homedir(), '.ssh'),
  path.join(os.homedir(), '.gnupg'),
  path.join(os.homedir(), '.aws'),
];

/** Real form of a path, its links followed; the resolved path when that fails. */
function realForm(target: string): string {
  return canonicalViaExistingAncestor(target) ?? path.resolve(target);
}

/**
 * Spellings under which a path may have been recorded. Up to 2.3 Windows kept
 * the letter case or abbreviated name it was given: those decisions stay valid.
 * The stored entry itself is never resolved again to grant trust.
 */
function recordedForms(target: string): string[] {
  const real = realForm(target);
  if (process.platform !== 'win32') return [real];
  const former = canonicalViaExistingAncestor(target, entry => fs.realpathSync(entry));
  return former ? [real, former] : [real];
}

/** Same folder, or below it. Working at the root of a disk never opens the whole disk. */
function isWithinFolder(form: string, folder: string): boolean {
  return path.dirname(folder) === folder ? exactPath(form).same(folder) : exactPath(form).inside(folder);
}

export class TrustFolderManager {
  private trustedFolders: Set<string> = new Set();
  private sessionFolders: Set<string> = new Set();
  private enforcementEnabled: boolean = true;
  private readonly isTestMode: boolean = process.env.NODE_ENV === 'test';

  constructor() {
    if (this.isTestMode) {
      // Keep tests hermetic: avoid mutating user config and disable enforcement by default.
      this.enforcementEnabled = false;
      return;
    }
    this.load();
  }

  /**
   * Check if a given path is within a trusted directory.
   */
  isTrusted(targetPath: string): boolean {
    if (!this.enforcementEnabled) return true;

    // A dangling symlink is followed to its target (audit 2026-10-21, n° 14).
    const forms = recordedForms(targetPath);
    const inside = (folder: string) => forms.some(form => isWithinFolder(form, folder));

    // Check if the path is within any trusted folder
    for (const trusted of [...this.trustedFolders, ...this.sessionFolders]) {
      if (inside(trusted)) return true;
    }

    // Also trust current working directory by default. It keeps the spelling it was
    // opened with (letter case, abbreviated name), the target has the real one.
    // A system folder is not trusted that way. The home directory still is: a
    // terminal often starts there, and refusing it would stop every file tool.
    const cwd = process.cwd();
    if (this.isBlocked(cwd) && !exactPath(realForm(cwd)).same(realForm(os.homedir()))) return false;
    return inside(cwd) || inside(realForm(cwd));
  }

  /** Explicit approval only: never inherits cwd or disabled enforcement. */
  isExplicitlyTrusted(targetPath: string): boolean {
    try {
      const forms = [realPathOf(targetPath), fs.realpathSync(targetPath)];
      return [...this.trustedFolders].some((trusted) => {
        try {
          if (fs.realpathSync(trusted) !== trusted) return false;
          return forms.some(form => isWithinFolder(form, trusted));
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  }

  /**
   * Check whether a path is inside the agent's own managed skills directory
   * (`~/.codebuddy/skills`).
   *
   * This is a READ-ONLY scoping helper, kept deliberately narrow: it is meant
   * to let read-only file tools (e.g. `view_file`) read the agent's own
   * SKILL.md files and helper scripts without a trust prompt, even when
   * enforcement is on and the skills dir is outside the workspace cwd.
   *
   * It does NOT add the directory to the trusted set and does NOT cover the
   * rest of `~/.codebuddy` (which holds credentials). Callers MUST additionally
   * confirm the invoking tool is read-only before honoring this — see the gate
   * in `tool-handler.ts`. Returning true here never authorizes a write.
   */
  isReadableSkillsPath(targetPath: string): boolean {
    const root = canonicalViaExistingAncestor(SKILLS_READ_DIR);
    const target = canonicalViaExistingAncestor(targetPath);
    if (!root || !target || !exactPath(target).inside(root)) return false;
    // Keep the original read exception narrow even for a missing leaf.
    const original = (name: string) => {
      try { return fs.realpathSync(name); } catch { return path.resolve(name); }
    };
    return exactPath(original(targetPath)).inside(original(SKILLS_READ_DIR));
  }

  /**
   * Check if a directory is in the always-blocked list.
   */
  isBlocked(dirPath: string): boolean {
    const resolved = path.resolve(dirPath);
    // A link, a macOS `/private` path or a Windows second name is the same folder.
    return ALWAYS_BLOCKED.some(blocked => restrictionPath(resolved).same(path.resolve(blocked)) ||
      restrictionPath(realForm(resolved)).same(realForm(blocked)));
  }

  /**
   * Add a directory to the trusted list.
   * Returns false if the directory is always-blocked.
   */
  trustFolder(dirPath: string): boolean {
    const resolved = path.resolve(dirPath);

    if (this.isBlocked(resolved)) {
      logger.warn(`Cannot trust blocked directory: ${resolved}`);
      return false;
    }

    let canonical: string;
    try { canonical = realPathOf(resolved); } catch { canonical = resolved; }
    if (this.isBlocked(canonical)) return false;
    this.trustedFolders.add(canonical);
    this.save();
    return true;
  }

  /** Explicit CLI --add-dir grant, never persisted or exposed as project trust. */
  trustSessionFolder(dirPath: string): boolean {
    const lexical = path.resolve(dirPath);
    const canonical = canonicalViaExistingAncestor(lexical);
    if (!canonical) return false;
    const secrets = getHomeCredentialRoots().flatMap(secret => [secret, realForm(secret)]);
    for (const root of [lexical, canonical]) {
      if (this.isBlocked(root) ||
        secrets.some(secret => restrictionPath(root).inside(secret) || restrictionPath(secret).inside(root))) return false;
    }
    this.sessionFolders.add(canonical);
    return true;
  }

  /**
   * Remove a directory from the trusted list.
   */
  untrustFolder(dirPath: string): boolean {
    const resolved = path.resolve(dirPath);
    // Stale approvals can be removed too. Resolving an entry is safe here: it only takes trust away.
    const forms = [resolved, ...recordedForms(resolved)];
    const removed = [...this.trustedFolders].filter(folder =>
      forms.some(form => restrictionPath(folder).same(form)) || restrictionPath(realForm(folder)).same(realForm(resolved)));
    for (const folder of removed) this.trustedFolders.delete(folder);
    if (removed.length > 0) this.save();
    return removed.length > 0;
  }

  /**
   * Get list of all trusted folders.
   */
  getTrustedFolders(): string[] {
    return [...this.trustedFolders];
  }

  /**
   * Enable or disable trust enforcement.
   */
  setEnforcement(enabled: boolean): void {
    this.enforcementEnabled = enabled;
  }

  /**
   * Check if enforcement is enabled.
   */
  isEnforcementEnabled(): boolean {
    return this.enforcementEnabled;
  }

  private load(): void {
    if (this.isTestMode) {
      return;
    }
    try {
      if (!fs.lstatSync(TRUST_FILE, { throwIfNoEntry: false })) return;
      const data = JSON.parse(fs.readFileSync(TRUST_FILE, 'utf-8'));
      if (Array.isArray(data.folders)) {
        for (const folder of data.folders) {
          if (typeof folder === 'string' && !this.isBlocked(folder)) {
            this.trustedFolders.add(path.resolve(folder));
          }
        }
      }
      if (typeof data.enforcement === 'boolean') {
        this.enforcementEnabled = data.enforcement;
      }
    } catch (error) {
      logger.warn(`Failed to load trusted folders: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private save(): void {
    if (this.isTestMode) {
      return;
    }
    try {
      if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
      }
        writeJsonAtomicSync(TRUST_FILE, {
          folders: [...this.trustedFolders],
          enforcement: this.enforcementEnabled,
        }, { mode: 0o600 });
    } catch (error) {
      logger.debug('Failed to save trusted folders', { error });
    }
  }
}

// Singleton
let trustFolderInstance: TrustFolderManager | null = null;

export function getTrustFolderManager(): TrustFolderManager {
  if (!trustFolderInstance) {
    trustFolderInstance = new TrustFolderManager();
  }
  return trustFolderInstance;
}

export function resetTrustFolderManager(): void {
  trustFolderInstance = null;
}
