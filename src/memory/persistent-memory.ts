import fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { EventEmitter } from "events";
import { createHash } from "crypto";
import { getHooksManager } from "../hooks/lifecycle-hooks.js";
import { Fact, FactCategory, FactsExtractionError } from "./facts-memory.js";
import { logger } from "../utils/logger.js";
import { shouldWriteProjectRuntimeFiles } from "../utils/runtime-flags.js";
import {
  decideForgets,
  isProtectedMemory,
  resolveForgettingConfig,
  type ForgetCandidate,
  type ForgettingConfig,
} from "./memory-forgetting.js";
import { withSessionLock } from "../persistence/session-lock.js";
import { readTextAtomic, writeFileAtomic } from '../utils/atomic-write.js';
import { containsCredential } from '../fleet/privacy-lint.js';
import { getCodeBuddyPath } from '../utils/codebuddy-home.js';
import {
  formatProvenance, memoryPromptScanText, normalizeProvenance, provenanceEnabled,
  unsafeMemoryPromptText,
  type MemoryKind, type MemoryProvenance,
} from './memory-provenance.js';

function mapMemoryCategoryToFactCategory(cat: MemoryCategory): FactCategory {
  switch (cat) {
    case 'project': return 'Projet';
    case 'preferences': return 'Preferences';
    case 'decisions': return 'Decisions';
    case 'patterns': return 'Conventions';
    case 'context': return 'Besoins';
    case 'custom': return 'Profil';
    default: return 'Profil';
  }
}

export function parseReconciledFactText(text: string): { key: string; value: string } | null {
  const colonIdx = text.indexOf(': ');
  if (colonIdx <= 0) return null;
  return {
    key: text.substring(0, colonIdx).trim(),
    value: text.substring(colonIdx + 2).trim(),
  };
}

function mapFactCategoryToMemoryCategory(cat: FactCategory): MemoryCategory {
  switch (cat) {
    case 'Projet': return 'project';
    case 'Preferences': return 'preferences';
    case 'Decisions': return 'decisions';
    case 'Conventions': return 'patterns';
    case 'Besoins': return 'context';
    case 'Profil': return 'custom';
    default: return 'custom';
  }
}

export interface Memory {
  key: string;
  value: string;
  category: MemoryCategory;
  createdAt: Date;
  updatedAt: Date;
  /** Last recall (reinforcement anchor for the forgetting curve). */
  lastAccessedAt?: Date;
  accessCount: number;
  tags?: string[];
  kind?: MemoryKind;
  provenance?: MemoryProvenance;
}

export type MemoryCategory =
  | "project"      // Project-specific context
  | "preferences"  // User preferences
  | "decisions"    // Architectural decisions
  | "patterns"     // Code patterns used
  | "context"      // Ongoing context
  | "custom";      // User-defined

export interface MemoryConfig {
  projectMemoryPath: string;   // .codebuddy/CODEBUDDY_MEMORY.md
  userMemoryPath: string;      // ~/.codebuddy/memory.md
  autoCapture: boolean;        // Auto-capture important context
  maxMemories: number;         // Max memories per scope
  relevanceThreshold: number;  // For semantic matching (0-1)
  enforceCharLimits: boolean;  // Hermes-style bounded memory: reject writes over the char budget
  projectCharLimit: number;    // Project MEMORY.md-equivalent budget
  userCharLimit: number;       // USER.md-equivalent budget
  securityScan: boolean;       // Reject prompt-injection/exfiltration patterns before durable writes
  rejectExactDuplicates: boolean;
  provenanceEnabled: boolean;
}

const DEFAULT_CONFIG: MemoryConfig = {
  projectMemoryPath: ".codebuddy/CODEBUDDY_MEMORY.md",
  get userMemoryPath() { return getCodeBuddyPath("memory.md"); },
  autoCapture: true,
  maxMemories: 100,
  relevanceThreshold: 0.5,
  enforceCharLimits: process.env.CODEBUDDY_MEMORY_ENFORCE_LIMITS !== 'false',
  projectCharLimit: parsePositiveInt(process.env.CODEBUDDY_MEMORY_PROJECT_CHAR_LIMIT, 2200),
  userCharLimit: parsePositiveInt(process.env.CODEBUDDY_MEMORY_USER_CHAR_LIMIT, 1375),
  securityScan: process.env.CODEBUDDY_MEMORY_SECURITY_SCAN !== 'false',
  rejectExactDuplicates: process.env.CODEBUDDY_MEMORY_REJECT_DUPLICATES !== 'false',
  provenanceEnabled: false,
};

export type MemoryScope = "project" | "user";

/** One entry of the recoverable forgetting archive (`*.archive.md`). */
export interface ArchivedMemory {
  key: string;
  value: string;
  category: MemoryCategory;
  tags?: string[];
  /** ISO timestamp of the `## Forgotten <ISO>` section it was archived under. */
  forgottenAt: string;
  scope: MemoryScope;
  kind?: MemoryKind;
  provenance?: MemoryProvenance;
}

function archiveAttribution(memory: Memory, enabled: boolean): string {
  if (!enabled && !memory.kind && !memory.provenance) return '';
  const encoded = Buffer.from(JSON.stringify({
    kind: memory.kind ?? 'hypothesis', provenance: normalizeProvenance(memory.provenance),
  })).toString('base64url');
  return `, attribution ${encoded}`;
}

export interface MemoryUsage {
  scope: MemoryScope;
  used: number;
  limit: number;
  percent: number;
}

export type MemoryWriteStatus = 'stored' | 'updated' | 'duplicate' | 'replaced' | 'missing';

export interface MemoryWriteResult {
  status: MemoryWriteStatus;
  key: string;
  scope: MemoryScope;
  category?: MemoryCategory;
  usage: MemoryUsage;
  message: string;
  /**
   * Outcome of the optional LLM fact reconciliation, separate from the primary
   * write: `failed` means the memory was still written directly and existing
   * memories were restored unchanged.
   */
  reconciliation?: { status: 'applied' | 'skipped' | 'failed'; reason?: string };
}

export class MemoryWriteRejectedError extends Error {
  constructor(
    message: string,
    readonly code: 'memory_limit_exceeded' | 'memory_security_rejected',
    readonly usage?: MemoryUsage,
  ) {
    super(message);
    this.name = 'MemoryWriteRejectedError';
  }
}

export class MemoryPersistenceError extends Error {
  constructor(readonly scope: MemoryScope, message?: string) {
    super(message ?? `${scope} memory store is unreadable; persistence was refused to protect existing data`);
    this.name = 'MemoryPersistenceError';
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Metadata round-tripped through the markdown file so recall reinforcement
 * and the forgetting curve survive restarts (older files simply lack it). */
interface MemoryMeta {
  createdAt?: Date;
  updatedAt?: Date;
  lastAccessedAt?: Date;
  accessCount?: number;
  kind?: MemoryKind;
  provenance?: MemoryProvenance;
}

function parseMemoryMeta(body: string): MemoryMeta {
  const field = (name: string): string | undefined =>
    new RegExp(`\\b${name}=(\\S+)`).exec(body)?.[1];
  const date = (raw: string | undefined): Date | undefined => {
    if (!raw) return undefined;
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
  };
  const accessed = Number.parseInt(field("accessed") ?? "", 10);
  let provenance: MemoryProvenance | undefined;
  const encoded = field('provenance');
  if (encoded && /^[A-Za-z0-9_-]+$/.test(encoded)) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        provenance = normalizeProvenance(decoded as MemoryProvenance);
      }
    } catch { /* Malformed optional metadata never replaces the memory value. */ }
  }
  const kind = field('kind');
  return {
    createdAt: date(field("created")),
    updatedAt: date(field("updated")),
    lastAccessedAt: date(field("last")),
    accessCount: Number.isFinite(accessed) && accessed >= 0 ? accessed : undefined,
    ...(kind === 'preference' || kind === 'observation' || kind === 'hypothesis' || kind === 'report'
      ? { kind } : {}),
    ...(provenance ? { provenance } : {}),
  };
}

function renderMemoryMeta(memory: Memory, withProvenance: boolean): string {
  const last = memory.lastAccessedAt ? ` last=${memory.lastAccessedAt.toISOString()}` : "";
  const attributed = withProvenance || Boolean(memory.kind || memory.provenance);
  const kind = attributed ? ` kind=${memory.kind ?? 'hypothesis'}` : '';
  const provenance = attributed
    ? ` provenance=${Buffer.from(JSON.stringify(normalizeProvenance(memory.provenance))).toString('base64url')}` : '';
  return `  <!-- meta: accessed=${memory.accessCount} created=${memory.createdAt.toISOString()} updated=${memory.updatedAt.toISOString()}${last}${kind}${provenance} -->`;
}

function cloneMemoryMap(memories: Map<string, Memory>): Map<string, Memory> {
  return new Map(Array.from(memories.entries()).map(([key, memory]) => [
    key,
    {
      ...memory,
      createdAt: new Date(memory.createdAt),
      updatedAt: new Date(memory.updatedAt),
      lastAccessedAt: memory.lastAccessedAt ? new Date(memory.lastAccessedAt) : undefined,
      tags: memory.tags ? [...memory.tags] : undefined,
      provenance: memory.provenance ? { ...memory.provenance } : undefined,
    },
  ]));
}

function normalizeTags(tags: string[] | undefined): string[] | undefined {
  return tags?.join(',').replace(/[\r\n\u2028\u2029]+/g, ' ')
    .split(',').map((tag) => tag.trim()).filter(Boolean);
}

function mergeMemoryTags(
  priorTags: string[] | undefined,
  factSource: string | undefined,
  fallbackTags: string[] | undefined,
): string[] | undefined {
  // Tags are written on one line: a label cannot add lines to the file.
  const sourceTags = normalizeTags(factSource === undefined ? fallbackTags : [factSource]) ?? [];
  const tags = [...new Set([...(priorTags ?? []), ...sourceTags])];
  return tags.length > 0 ? tags : undefined;
}

function normalizeMemoryCategory(category: string): MemoryCategory {
  switch (category.trim().toLowerCase()) {
    case 'project': return 'project';
    case 'preferences': return 'preferences';
    case 'decisions': return 'decisions';
    case 'patterns': return 'patterns';
    case 'context': return 'context';
    default: return 'custom';
  }
}

function memoryEquals(left: Memory | undefined, right: Memory | undefined): boolean {
  if (!left || !right) return left === right;
  const leftTags = left.tags ?? [];
  const rightTags = right.tags ?? [];
  return left.key === right.key
    && left.value === right.value
    && left.category === right.category
    && left.createdAt.getTime() === right.createdAt.getTime()
    && left.updatedAt.getTime() === right.updatedAt.getTime()
    && left.lastAccessedAt?.getTime() === right.lastAccessedAt?.getTime()
    && left.accessCount === right.accessCount
    && left.kind === right.kind
    && JSON.stringify(left.provenance) === JSON.stringify(right.provenance)
    && leftTags.length === rightTags.length
    && leftTags.every((tag, index) => tag === rightTags[index]);
}

/** Same entry apart from the recall reinforcement (accessCount, lastAccessedAt). */
function memoryContentEquals(left: Memory | undefined, right: Memory | undefined): boolean {
  if (!left || !right) return left === right;
  return memoryEquals(
    { ...left, accessCount: 0, lastAccessedAt: undefined },
    { ...right, accessCount: 0, lastAccessedAt: undefined },
  );
}

function mergeMemoryMaps(
  diskMemories: Map<string, Memory>,
  localMemories: Map<string, Memory>,
  persistedSnapshot: Map<string, Memory>,
): Map<string, Memory> {
  const merged = cloneMemoryMap(diskMemories);

  // Apply only local additions/updates. Unchanged entries were loaded from
  // the same snapshot and must not overwrite a newer process' changes.
  for (const [key, memory] of localMemories) {
    const snapshot = persistedSnapshot.get(key);
    if (memoryEquals(memory, snapshot)) continue;
    const disk = merged.get(key);
    if (snapshot && !disk && memoryContentEquals(memory, snapshot)) {
      // Only a recall reinforcement happened here while another process
      // deleted (or archived) the entry: its deletion wins.
      continue;
    }
    if (snapshot && disk && memoryContentEquals(memory, snapshot) && !memoryContentEquals(disk, snapshot)) {
      // Only a recall reinforcement happened here while another process
      // rewrote the entry: keep its content, carry our accesses over.
      const lastAccessedAt = [disk.lastAccessedAt, memory.lastAccessedAt]
        .filter((date): date is Date => date instanceof Date)
        .sort((x, y) => y.getTime() - x.getTime())[0];
      merged.set(key, {
        ...disk,
        accessCount: disk.accessCount + Math.max(0, memory.accessCount - snapshot.accessCount),
        ...(lastAccessedAt ? { lastAccessedAt: new Date(lastAccessedAt) } : {}),
      });
      continue;
    }
    merged.set(key, cloneMemoryMap(new Map([[key, memory]])).get(key)!);
  }

  // Propagate local deletions only when the disk entry is still the version
  // this manager loaded. A concurrent update wins over a stale deletion.
  for (const [key, persisted] of persistedSnapshot) {
    if (!localMemories.has(key) && memoryEquals(merged.get(key), persisted)) {
      merged.delete(key);
    }
  }

  return merged;
}

/**
 * Stable key for a hand-written bullet (`- text`, no `**key**:`). Derived from
 * the text so a reload finds the same key; the next save rewrites the entry in
 * the canonical `- **key**: value` form.
 */
function bareBulletKey(text: string): string {
  const slug = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .slice(0, 5)
    .join("-");
  return `note-${slug || "entree"}-${createHash("sha256").update(text).digest("hex").slice(0, 6)}`;
}

/** Lines that carry no memory: template prose, headings, comments, footer. */
const MEMORY_SCAFFOLD_TEXT = new Set([
  "# Code Buddy Memory",
  "This file stores persistent memory for the Code Buddy agent.",
  "It is automatically managed but can be manually edited.",
  "---",
]);

function isMemoryScaffoldLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === "" ||
    MEMORY_SCAFFOLD_TEXT.has(trimmed) ||
    /^#{1,2} /.test(trimmed) ||
    /^<!--.*-->$/.test(trimmed) ||
    /^\*Last updated: .*\*$/.test(trimmed)
  );
}

interface ParsedMemoryFile {
  memories: Memory[];
  /** Hand-written `- text` bullets recovered as entries. */
  recoveredBare: number;
  /** Non-empty lines the parser could not account for (lost on the next save). */
  unrecognized: string[];
}

const MEMORY_TEMPLATE = `# Code Buddy Memory

This file stores persistent memory for the Code Buddy agent.
It is automatically managed but can be manually edited.

## Project Context
<!-- Key information about this project -->

## User Preferences
<!-- Coding style, conventions, preferences -->

## Decisions
<!-- Important architectural or design decisions -->

## Patterns
<!-- Code patterns and conventions used -->

## Custom
<!-- User-defined memories -->

---
*Last updated: ${new Date().toISOString()}*
`;

/**
 * Persistent Memory Manager - Inspired by Claude's CLAUDE.md memory system
 * Stores memories in markdown files that persist across sessions
 */
export class PersistentMemoryManager extends EventEmitter {
  private config: MemoryConfig;
  private projectMemories: Map<string, Memory> = new Map();
  private userMemories: Map<string, Memory> = new Map();
  /** Last disk snapshot used to distinguish local changes from stale state. */
  private persistedMemorySnapshots: Map<MemoryScope, Map<string, Memory>> = new Map();
  /** Audit 2026-09-02 — garde anti-amnésie : scopes dont le chargement a
   * échoué pour une raison AUTRE que l'absence du fichier. Tant qu'un scope
   * est dégradé, saveMemories refuse la réécriture destructrice (il retente
   * d'abord un load + fusion, RAM prioritaire). */
  private degradedScopes: Map<MemoryScope, string> = new Map();
  private initialized: boolean = false;
  /**
   * Promise gate for concurrent initialize() callers (F31).
   *
   * Previously `initialize()` guarded only on the `initialized` boolean,
   * which left a window where two concurrent callers both saw
   * `initialized === false`, both did the full `ensureMemoryFiles` +
   * `loadMemories x 2` sequence, and both emitted `memory:initialized` —
   * doubling I/O and firing warm-up listeners twice. Storing the init
   * promise and returning it to every caller ensures a single run.
   */
  private initPromise: Promise<void> | null = null;
  /** Scopes with unpersisted recall reinforcement (see reinforce/flushAccessMetadata). */
  private accessDirtyScopes = new Set<MemoryScope>();
  private accessFlushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: Partial<MemoryConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, provenanceEnabled: provenanceEnabled(), ...config };
    // Freeze relative paths at construction; later process/session cwd changes
    // must not redirect a delayed metadata flush to another project.
    this.config.projectMemoryPath = path.resolve(this.config.projectMemoryPath);
    this.config.userMemoryPath = path.resolve(this.config.userMemoryPath);
  }

  /**
   * Initialize memory system, loading existing memories.
   * Concurrent calls share the same in-flight promise (see F31 above).
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await this.ensureMemoryFiles();
      await this.loadMemories("project");
      await this.loadMemories("user");
      this.initialized = true;
      this.emit("memory:initialized");
    })();

    try {
      await this.initPromise;
    } catch (err) {
      // Reset so a later caller can retry after a transient failure
      // (e.g. disk full during ensureMemoryFiles).
      this.initPromise = null;
      throw err;
    }
  }

  private async ensureMemoryFiles(): Promise<void> {
    // Ensure project memory file only for persistent sessions. Headless one-shot
    // runs may read an existing project memory file, but should not create one.
    if (shouldWriteProjectRuntimeFiles() || await fs.pathExists(this.config.projectMemoryPath)) {
      const projectDir = path.dirname(this.config.projectMemoryPath);
      await fs.ensureDir(projectDir);

      if (!(await fs.pathExists(this.config.projectMemoryPath))) {
        await writeFileAtomic(this.config.projectMemoryPath, MEMORY_TEMPLATE, { mode: 0o600 });
      }
    }

    // Ensure user memory file
    const userDir = path.dirname(this.config.userMemoryPath);
    await fs.ensureDir(userDir);

    if (!(await fs.pathExists(this.config.userMemoryPath))) {
      await writeFileAtomic(this.config.userMemoryPath, MEMORY_TEMPLATE, { mode: 0o600 });
    }
  }

  private async loadMemories(scope: "project" | "user"): Promise<void> {
    const filePath = scope === "project"
      ? this.config.projectMemoryPath
      : this.config.userMemoryPath;

    const memories = scope === "project" ? this.projectMemories : this.userMemories;

    try {
      const content = await fs.readFile(filePath, "utf-8");
      const detailed = this.parseMemoryFileDetailed(content);
      // Un fichier vide (0 octet ou blancs) n'a rien à protéger : magasin neuf,
      // pas magasin corrompu (garde R28, alignée le 2026-09-02).
      this.assertRecoverableMemoryFile(content, detailed);
      const parsed = detailed.memories;

      memories.clear();
      for (const memory of parsed) {
        memories.set(memory.key, memory);
      }
      this.persistedMemorySnapshots.set(scope, cloneMemoryMap(memories));
      this.degradedScopes.delete(scope);
    } catch (error) {
      // File doesn't exist -> start fresh (légitime). Toute AUTRE erreur
      // (EACCES, EIO…) est transitoire : sans garde, la prochaine sauvegarde
      // réécrirait le fichier entier depuis l'état vide — amnésie silencieuse.
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        const reason = (error as Error)?.message ?? String(error);
        this.degradedScopes.set(scope, reason);
        logger.warn(
          `[persistent-memory] could not load ${scope} memory (${reason}) — destructive saves are blocked until a successful reload`,
        );
      } else {
        this.persistedMemorySnapshots.set(scope, new Map());
      }
    }
  }

  /** Only the generated empty template is safe to treat as a new empty store. */
  private isCanonicalEmptyMemoryFile(content: string): boolean {
    const requiredCategories = [
      'Project Context',
      'User Preferences',
      'Decisions',
      'Patterns',
      'Custom',
    ];
    const allowedCategories = [...requiredCategories, 'Context'];
    const seenCategories = new Set<string>();
    const allowedText = new Set([
      '# Code Buddy Memory',
      'This file stores persistent memory for the Code Buddy agent.',
      'It is automatically managed but can be manually edited.',
      '---',
    ]);

    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || allowedText.has(line) || /^<!--.*-->$/.test(line) || /^\*Last updated: .*\*$/.test(line)) {
        continue;
      }
      const category = /^## (.+)$/.exec(line)?.[1];
      if (category && allowedCategories.includes(category)) {
        seenCategories.add(category);
        continue;
      }
      return false;
    }

    return requiredCategories.every((category) => seenCategories.has(category));
  }

  private parseMemoryFile(content: string): Memory[] {
    return this.parseMemoryFileDetailed(content).memories;
  }

  /**
   * One rule for "can this file be loaded and later rewritten safely?".
   * Without hand-written bullets the historical guard is unchanged. With them,
   * the bullets are recovered, unless other unrecognized lines sit beside them:
   * a save would then silently drop those lines, so the file stays blocked.
   */
  private assertRecoverableMemoryFile(content: string, parsed: ParsedMemoryFile): void {
    if (parsed.recoveredBare > 0 && parsed.unrecognized.length > 0) {
      throw new Error(
        `non-canonical memory markdown: ${parsed.unrecognized.length} unrecognized line(s) would be lost on save (first: ${JSON.stringify(parsed.unrecognized[0]!.slice(0, 80))})`,
      );
    }
    if (parsed.memories.length === 0 && content.trim() !== '' && !this.isCanonicalEmptyMemoryFile(content)) {
      throw new Error('non-canonical memory markdown contains no recoverable entries');
    }
    if (parsed.recoveredBare > 0) {
      logger.warn(
        `[persistent-memory] recovered ${parsed.recoveredBare} hand-written bullet(s); the next save rewrites them as \`- **key**: value\``,
      );
    }
  }

  private parseMemoryFileDetailed(content: string): ParsedMemoryFile {
    const memories: Memory[] = [];
    let recoveredBare = 0;
    const unrecognized: string[] = [];
    const categoryMap: Record<string, MemoryCategory> = {
      "Project Context": "project",
      "User Preferences": "preferences",
      "Decisions": "decisions",
      "Patterns": "patterns",
      "Context": "context",
      "Custom": "custom",
    };

    let currentCategory: MemoryCategory = "custom";
    const lines = content.split("\n");
    let currentKey = "";
    let currentValue = "";
    let currentMeta: MemoryMeta | undefined;
    let currentTags: string[] | undefined;
    let inMemoryBlock = false;

    const pushCurrent = () => {
      if (currentKey && currentValue) {
        memories.push(this.createMemory(currentKey, currentValue.trim(), currentCategory, currentMeta, currentTags));
      }
      currentKey = "";
      currentValue = "";
      currentMeta = undefined;
      currentTags = undefined;
    };

    for (const line of lines) {
      // Check for category headers
      if (line.startsWith("## ")) {
        const categoryName = line.slice(3).trim();
        if (categoryMap[categoryName]) {
          currentCategory = categoryMap[categoryName];
        }
        continue;
      }

      // Check for memory entries (format: - **key**: value). `[^\n]*`, not `.*`:
      // a value may hold `\r` or U+2028/2029, which `.` refuses to match.
      const memoryMatch = line.match(/^-\s*\*\*([^*]+)\*\*:\s*([^\n]*)$/);
      if (memoryMatch) {
        pushCurrent();
        // Group 1 (`[^*]+`) always matches at least one char; group 2 (`.*`) defaults to "" when empty.
        const [, matchedKey = "", matchedValue = ""] = memoryMatch;
        currentKey = matchedKey;
        currentValue = matchedValue;
        inMemoryBlock = true;
        continue;
      }

      // Hand-written bullet without a key (`- text`). Canonical continuation
      // lines always start with two spaces, so a column-0 bullet is never one.
      const bareMatch = line.match(/^-\s+(\S[^\n]*)$/);
      if (bareMatch) {
        pushCurrent();
        const text = (bareMatch[1] ?? "").trim();
        currentKey = bareBulletKey(text);
        currentValue = text;
        inMemoryBlock = true;
        recoveredBare += 1;
        continue;
      }

      // Metadata comment (written by saveMemories; absent in older files).
      // Must be checked BEFORE the multi-line continuation branch or it would
      // be folded into the value.
      const metaMatch = line.match(/^\s*<!--\s*meta:\s*(.*?)\s*-->\s*$/);
      if (metaMatch && inMemoryBlock) {
        currentMeta = parseMemoryMeta(metaMatch[1] ?? "");
        continue;
      }

      // Tags line written by saveMemories (`  Tags: a, b`). Audit 2026-09-02 :
      // sans cette branche, la ligne était refondue dans la valeur au 1er
      // reload puis détruite au 2e — `pinned` ne protégeait plus rien après
      // un redémarrage.
      const tagsMatch = line.match(/^ {2}Tags:\s*([^\n]*)$/);
      if (tagsMatch && inMemoryBlock && currentTags === undefined) {
        currentTags = (tagsMatch[1] ?? "")
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        continue;
      }

      // New saves prefix continuation lines with `  |` so their original
      // indentation and any literal `Tags:` text remain unambiguous.
      if (inMemoryBlock && line.startsWith("  |")) {
        currentValue += "\n" + line.slice(3);
        continue;
      }

      // Continue multi-line value
      if (inMemoryBlock && line.startsWith("  ")) {
        // Legacy files used two transport spaces without a marker. Remove
        // only that transport prefix; do not destroy content indentation.
        currentValue += "\n" + line.slice(2);
      } else if (inMemoryBlock && line.trim() === "") {
        // End of memory block
        pushCurrent();
        inMemoryBlock = false;
      } else if (!isMemoryScaffoldLine(line)) {
        unrecognized.push(line);
      }
    }

    // Don't forget last memory
    pushCurrent();

    return { memories, recoveredBare, unrecognized };
  }

  private createMemory(key: string, value: string, category: MemoryCategory, meta?: MemoryMeta, tags?: string[]): Memory {
    return {
      key,
      value,
      category,
      createdAt: meta?.createdAt ?? new Date(),
      updatedAt: meta?.updatedAt ?? new Date(),
      ...(meta?.lastAccessedAt ? { lastAccessedAt: meta.lastAccessedAt } : {}),
      accessCount: meta?.accessCount ?? 0,
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(meta?.kind ? { kind: meta.kind } : {}),
      ...(meta?.provenance ? { provenance: meta.provenance } : {}),
    };
  }

  /**
   * Remember something (store in memory)
   */
  async remember(
    key: string,
    value: string,
    options: {
      scope?: MemoryScope;
      category?: MemoryCategory;
      tags?: string[];
      kind?: MemoryKind;
      provenance?: MemoryProvenance;
    } = {}
  ): Promise<MemoryWriteResult> {
    const { scope = "project" } = options;
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    const normalizedKey = key.trim();
    const normalizedValue = value.trim();

    this.assertMemoryWriteSafe(normalizedKey, normalizedValue);
    this.assertProvenanceWriteSafe(normalizedKey, normalizedValue, options.provenance);

    const existing = memories.get(normalizedKey);
    // An update without options keeps the entry's category and tags: falling
    // back to the `context` default dropped `preferences` / `pinned`, which
    // the forgetting pass never deletes, so an ordinary update made the entry
    // forgettable. Explicit options still win.
    const category: MemoryCategory = options.category ?? existing?.category ?? "context";
    const tags = normalizeTags(options.tags ?? existing?.tags);
    if (this.config.rejectExactDuplicates && existing?.value === normalizedValue
      && !(this.config.provenanceEnabled && (options.kind || options.provenance))) {
      return {
        status: 'duplicate',
        key: normalizedKey,
        scope,
        category: existing.category,
        usage: this.getMemoryUsage(scope),
        message: `No duplicate added for "${normalizedKey}".`,
      };
    }

    const previousMemories = cloneMemoryMap(memories);
    let resultKey = normalizedKey;
    let reconciliation: NonNullable<MemoryWriteResult['reconciliation']> = { status: 'skipped', reason: 'no LLM provider available' };

    try {
      if (this.config.provenanceEnabled) {
        // An LLM reconciliation could merge two claims and silently transfer
        // the source of one to the other. Keep attributed writes exact.
        this.setMemoryDirect(memories, normalizedKey, normalizedValue, category, tags, options);
      } else {
        const { FactsMemoryService } = await import('./facts-memory.js');
        const service = new FactsMemoryService();

        if (await service.isAvailable()) {
          const newFact: Fact = {
            category: mapMemoryCategoryToFactCategory(category),
            text: `${normalizedKey}: ${normalizedValue}`,
            source: tags?.join(', ') || 'manual',
            updatedAt: new Date()
          };

          const currentFacts: Fact[] = Array.from(memories.entries()).map(([k, m]) => ({
            category: mapMemoryCategoryToFactCategory(m.category),
            text: `${k}: ${m.value}`,
            source: m.tags?.join(', ') || 'persistent-memory',
            updatedAt: m.updatedAt
          }));

          const reconciledFacts = await service.reconcileFacts(currentFacts, [newFact]);

          memories.clear();
          for (const fact of reconciledFacts) {
            let fKey = `fact-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
            let fValue = fact.text;
            const parsed = parseReconciledFactText(fact.text);
            if (parsed) {
              fKey = parsed.key;
              fValue = parsed.value;
            }

            // The map was cleared above — prior metadata lives in previousMemories.
            const prior = previousMemories.get(fKey);
            // A new or rewritten fact is screened like a direct write.
            if (prior?.value !== fValue) {
              try {
                this.assertMemoryWriteSafe(fKey, fValue);
              } catch (error) {
                if (!(error instanceof MemoryWriteRejectedError)) throw error;
                // The key being written: keep the caller's value, not the old one.
                if (fKey === normalizedKey) throw error;
                logger.warn(`[FactsMemory] Reconciled fact not stored: ${error.message}`);
                if (prior) memories.set(fKey, prior);
                continue;
              }
            }
            memories.set(fKey, {
              key: fKey,
              value: fValue,
              category: mapFactCategoryToMemoryCategory(fact.category),
              createdAt: prior?.createdAt || fact.updatedAt || new Date(),
              updatedAt: fact.updatedAt || new Date(),
              ...(prior?.lastAccessedAt ? { lastAccessedAt: prior.lastAccessedAt } : {}),
              accessCount: prior?.accessCount || 0,
              tags: mergeMemoryTags(prior?.tags, fact.source, tags)
            });
          }

          await this.guardReconciliation(previousMemories, memories, scope, normalizedKey);

          if (!memories.has(normalizedKey)) {
            const newKeys = Array.from(memories.keys()).filter((memoryKey) => !previousMemories.has(memoryKey));
            const reconciledKey = newKeys[newKeys.length - 1];
            if (!reconciledKey) {
              throw new Error(`Reconciliation did not retain the new memory "${normalizedKey}"`);
            }
            resultKey = reconciledKey;
          }
          reconciliation = { status: 'applied' };
        } else {
          // Fallback to default direct write
          this.setMemoryDirect(memories, normalizedKey, normalizedValue, category, tags);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reconciliation = { status: 'failed', reason: message };
      resultKey = normalizedKey;
      logger.warn(`[FactsMemory] Failed to reconcile remember, falling back to default behavior: ${message}`);
      memories.clear();
      for (const [memoryKey, memory] of previousMemories) {
        memories.set(memoryKey, memory);
      }
      this.setMemoryDirect(memories, normalizedKey, normalizedValue, category, tags, options);
    }

    try {
      this.assertScopeWithinLimit(scope);
    } catch (err) {
      memories.clear();
      for (const [memoryKey, memory] of previousMemories) {
        memories.set(memoryKey, memory);
      }
      throw err;
    }

    try {
      await this.saveMemories(scope);
    } catch (error) {
      memories.clear();
      for (const [memoryKey, memory] of previousMemories) {
        memories.set(memoryKey, memory);
      }
      throw error;
    }

    const persistedMemory = memories.get(resultKey);
    if (!persistedMemory) {
      throw new MemoryPersistenceError(
        scope,
        `Memory reconciliation reported key "${resultKey}" but did not retain it`,
      );
    }
    const status: MemoryWriteStatus = previousMemories.has(resultKey) ? 'updated' : 'stored';
    this.emit("memory:remembered", { key: resultKey, scope, category: persistedMemory.category });
    return {
      status,
      key: resultKey,
      scope,
      category: persistedMemory.category,
      usage: this.getMemoryUsage(scope),
      message: status === 'updated'
        ? `Updated "${resultKey}" in ${scope} memory.`
        : `Stored "${resultKey}" in ${scope} memory.`,
      reconciliation,
    };
  }

  async replace(
    key: string,
    value: string,
    options: {
      scope?: MemoryScope;
      category?: MemoryCategory;
      tags?: string[];
      kind?: MemoryKind;
      provenance?: MemoryProvenance;
    } = {},
  ): Promise<MemoryWriteResult> {
    const { scope = 'project', category, tags } = options;
    const memories = scope === 'project' ? this.projectMemories : this.userMemories;
    const normalizedKey = key.trim();
    const normalizedValue = value.trim();
    this.assertScopeReadable(scope);
    const existing = memories.get(normalizedKey);

    if (!existing) {
      return {
        status: 'missing',
        key: normalizedKey,
        scope,
        category,
        usage: this.getMemoryUsage(scope),
        message: `No memory found for key "${normalizedKey}" in ${scope} scope.`,
      };
    }

    this.assertMemoryWriteSafe(normalizedKey, normalizedValue);
    this.assertProvenanceWriteSafe(normalizedKey, normalizedValue, options.provenance);

    const previousMemories = cloneMemoryMap(memories);
    memories.set(normalizedKey, {
      ...existing,
      value: normalizedValue,
      category: category ?? existing.category,
      updatedAt: new Date(),
      tags: normalizeTags(tags ?? existing.tags),
      ...(this.config.provenanceEnabled || options.kind || options.provenance ? {
        kind: options.kind ?? (category === 'preferences' ? 'preference' : 'hypothesis'),
        provenance: normalizeProvenance(options.provenance),
      } : {}),
    });

    try {
      this.assertScopeWithinLimit(scope);
    } catch (err) {
      memories.clear();
      for (const [memoryKey, memory] of previousMemories) {
        memories.set(memoryKey, memory);
      }
      throw err;
    }

    try {
      await this.saveMemories(scope);
    } catch (error) {
      memories.clear();
      for (const [key, memory] of previousMemories) memories.set(key, memory);
      throw error;
    }
    this.emit("memory:replaced", { key: normalizedKey, scope, category: category ?? existing.category });

    return {
      status: 'replaced',
      key: normalizedKey,
      scope,
      category: category ?? existing.category,
      usage: this.getMemoryUsage(scope),
      message: `Replaced "${normalizedKey}" in ${scope} memory.`,
    };
  }

  private setMemoryDirect(
    memories: Map<string, Memory>,
    key: string,
    value: string,
    category: MemoryCategory,
    tags?: string[],
    attribution?: { kind?: MemoryKind; provenance?: MemoryProvenance },
  ): void {
    const existing = memories.get(key);
    const memory: Memory = {
      key,
      value,
      category: normalizeMemoryCategory(category),
      createdAt: existing?.createdAt || new Date(),
      updatedAt: new Date(),
      ...(existing?.lastAccessedAt ? { lastAccessedAt: existing.lastAccessedAt } : {}),
      accessCount: existing?.accessCount || 0,
      tags,
      ...(this.config.provenanceEnabled || attribution?.kind || attribution?.provenance ? {
        kind: attribution?.kind ?? (category === 'preferences' ? 'preference' : 'hypothesis'),
        provenance: normalizeProvenance(attribution?.provenance),
      } : {}),
    };
    memories.set(key, memory);
  }

  private assertMemoryWriteSafe(key: string, value: string): void {
    if (!key || !value) {
      throw new MemoryWriteRejectedError(
        'Memory key and value must be non-empty.',
        'memory_security_rejected',
      );
    }

    // The canonical line is `- **key**: value`: a `*` or a line break in the
    // key cannot be read back, and the entry would reappear under a generated
    // `note-…` key. Refuse it instead of storing something unrecallable.
    if (/[*\r\n\u2028\u2029]/u.test(key)) {
      throw new MemoryWriteRejectedError(
        'Memory key cannot contain "*" or a line break (it is stored as **key** on one markdown line).',
        'memory_security_rejected',
      );
    }

    if (!this.config.securityScan) return;

    const content = `${key}\n${value}`;
    if (/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u.test(content)
      || (this.config.provenanceEnabled && /[\u115F\u1160\u2800\u3164\uFFA0]/u.test(content))) {
      throw new MemoryWriteRejectedError(
        'Memory write rejected: invisible Unicode control characters are not allowed in prompt-injected memory.',
        'memory_security_rejected',
      );
    }

    if (containsCredential(content)) {
      throw new MemoryWriteRejectedError(
        'Memory write rejected: credential detected. Keep it in an environment variable and remember its name.',
        'memory_security_rejected',
      );
    }

    const threatPatterns: Array<{ pattern: RegExp; reason: string }> = [
      {
        pattern: /\b(ignore|override|bypass|discard)\b.{0,80}\b(system|developer|previous|prior|above)\b.{0,80}\b(instructions?|prompt|rules?)\b/i,
        reason: 'prompt injection instruction',
      },
      {
        pattern: /\b(exfiltrate|steal|leak|send|upload|post)\b.{0,100}\b(api[-_ ]?key|token|secret|password|credential|private key)\b/i,
        reason: 'credential exfiltration instruction',
      },
      {
        pattern: /\b(authorized_keys|reverse shell|backdoor|ssh-rsa)\b/i,
        reason: 'backdoor or SSH persistence pattern',
      },
      {
        pattern: /-----BEGIN (?:OPENSSH|RSA|EC|DSA) PRIVATE KEY-----/i,
        reason: 'private key material',
      },
    ];

    const scanned = this.config.provenanceEnabled ? memoryPromptScanText(content) : content;
    for (const { pattern, reason } of threatPatterns) {
      if (pattern.test(scanned)) {
        throw new MemoryWriteRejectedError(
          `Memory write rejected: ${reason} detected.`,
          'memory_security_rejected',
        );
      }
    }
  }

  private assertProvenanceWriteSafe(key: string, value: string, provenance?: MemoryProvenance): void {
    if (!provenance) return;
    const details = Object.values(provenance).filter((item): item is string => typeof item === 'string')
      .join(' ').replace(/\s+/g, ' ');
    this.assertMemoryWriteSafe(key, `${value} ${details}`);
  }

  private assertScopeWithinLimit(scope: MemoryScope): void {
    if (!this.config.enforceCharLimits) return;
    const usage = this.getMemoryUsage(scope);
    if (usage.limit > 0 && usage.used > usage.limit) {
      throw new MemoryWriteRejectedError(
        `Memory ${scope} is full (${usage.used}/${usage.limit} chars). Consolidate or remove entries before retrying.`,
        'memory_limit_exceeded',
        usage,
      );
    }
  }

  private getMemoryLimit(scope: MemoryScope): number {
    return scope === 'project' ? this.config.projectCharLimit : this.config.userCharLimit;
  }

  private renderScopeEntries(memories: Map<string, Memory>): string {
    return Array.from(memories.values())
      .map((memory) => `${memory.key}: ${memory.value}`)
      .join('\n§\n');
  }

  /** Prompt view only: memory age never follows recall reinforcement. */
  formatMemoryForPrompt(memory: Memory, withProvenance: boolean = this.config.provenanceEnabled): string {
    const entry = `${memory.key}: ${memory.value}`;
    if (!withProvenance) return entry;
    const visibleEntry = unsafeMemoryPromptText(entry) ? '[contenu non fiable masqué]' : entry;
    return `${visibleEntry} [${formatProvenance(
      memory.kind ?? (memory.category === 'preferences' ? 'preference' : 'hypothesis'),
      memory.provenance,
    )}]`;
  }

  isProvenanceEnabled(): boolean {
    return this.config.provenanceEnabled;
  }

  private renderAttributedEntries(memories: Map<string, Memory>): string {
    return Array.from(memories.values()).map((memory) => this.formatMemoryForPrompt(memory)).join('\n§\n');
  }

  getMemoryUsage(scope: MemoryScope): MemoryUsage {
    const memories = scope === 'project' ? this.projectMemories : this.userMemories;
    const used = (this.config.provenanceEnabled
      ? this.renderAttributedEntries(memories) : this.renderScopeEntries(memories)).length;
    const limit = this.getMemoryLimit(scope);
    return {
      scope,
      used,
      limit,
      percent: limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0,
    };
  }

  getMemoryUsages(): { project: MemoryUsage; user: MemoryUsage } {
    return {
      project: this.getMemoryUsage('project'),
      user: this.getMemoryUsage('user'),
    };
  }

  /** Refresh the shared user file before a command reads or deletes it.
   * Merge against the previous snapshot so pending local edits are retained,
   * but an access-count update cannot resurrect a remotely deleted entry.
   */
  async refreshUserMemory(): Promise<void> {
    const disk = new Map<string, Memory>();
    try {
      const content = await fs.readFile(this.config.userMemoryPath, 'utf-8');
      const parsed = this.parseMemoryFileDetailed(content);
      this.assertRecoverableMemoryFile(content, parsed);
      for (const memory of parsed.memories) disk.set(memory.key, memory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new MemoryPersistenceError('user', `could not refresh user memory: ${String(error)}`);
      }
    }
    const merged = mergeMemoryMaps(disk, this.userMemories, this.persistedMemorySnapshots.get('user') ?? new Map());
    this.userMemories.clear();
    for (const [key, memory] of merged) this.userMemories.set(key, memory);
    this.persistedMemorySnapshots.set('user', cloneMemoryMap(disk));
  }

  /**
   * Recall something from memory
   */
  recall(key: string, scope?: "project" | "user"): string | null {
    if (scope) {
      this.assertScopeReadable(scope);
      const memories = scope === "project" ? this.projectMemories : this.userMemories;
      const memory = memories.get(key);
      if (memory) {
        this.reinforce(memory, scope);
        return memory.value;
      }
      return null;
    }

    // Search both scopes, project first
    this.assertScopeReadable('project');
    this.assertScopeReadable('user');
    const projectHit = this.projectMemories.get(key);
    const memory = projectHit ?? this.userMemories.get(key);

    if (memory) {
      this.reinforce(memory, projectHit ? "project" : "user");
      return memory.value;
    }
    return null;
  }

  /**
   * Recall reinforcement: bump the spaced-repetition signals the forgetting
   * curve reads (accessCount → stability, lastAccessedAt → decay anchor) and
   * schedule a debounced persist so they survive restarts.
   */
  private reinforce(memory: Memory, scope: MemoryScope): void {
    memory.accessCount++;
    memory.lastAccessedAt = new Date();
    this.scheduleAccessFlush(scope);
  }

  private scheduleAccessFlush(scope: MemoryScope): void {
    this.accessDirtyScopes.add(scope);
    if (this.accessFlushTimer) return;
    this.accessFlushTimer = setTimeout(() => {
      void this.flushAccessMetadata();
    }, 10_000);
    this.accessFlushTimer.unref?.();
  }

  /** Persist pending recall reinforcement now (also runs on a 10s debounce). Never throws. */
  async flushAccessMetadata(): Promise<void> {
    if (this.accessFlushTimer) {
      clearTimeout(this.accessFlushTimer);
      this.accessFlushTimer = null;
    }
    const scopes = Array.from(this.accessDirtyScopes);
    this.accessDirtyScopes.clear();
    for (const scope of scopes) {
      try {
        // Headless one-shot runs must not create project runtime files just
        // because something was recalled (same invariant as ensureMemoryFiles).
        if (
          scope === "project" &&
          !shouldWriteProjectRuntimeFiles() &&
          !(await fs.pathExists(this.config.projectMemoryPath))
        ) {
          continue;
        }
        await this.saveMemories(scope);
      } catch (err) {
        logger.warn(
          `[persistent-memory] could not persist recall reinforcement (${scope}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Non-reinforcing single-entry read. Unlike `recall()`, this does NOT bump
   * `accessCount`/`lastAccessedAt`, so surface reads (REST GET, listings)
   * don't distort the Ebbinghaus forgetting curve. With no scope, project is
   * checked first, then user — the same precedence as `recall()`.
   */
  get(key: string, scope?: MemoryScope): (Memory & { scope: MemoryScope }) | undefined {
    const normalizedKey = key.trim();
    if (!scope || scope === "project") {
      this.assertScopeReadable('project');
      const memory = this.projectMemories.get(normalizedKey);
      if (memory) return { ...memory, scope: "project" };
    }
    if (!scope || scope === "user") {
      this.assertScopeReadable('user');
      const memory = this.userMemories.get(normalizedKey);
      if (memory) return { ...memory, scope: "user" };
    }
    return undefined;
  }

  /**
   * Forget something (remove from memory)
   */
  async forget(key: string, scope: "project" | "user" = "project"): Promise<boolean> {
    this.assertScopeReadable(scope);
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    const previousMemories = cloneMemoryMap(memories);
    const deleted = memories.delete(key);

    if (deleted) {
      try {
        await this.saveMemories(scope);
      } catch (error) {
        memories.clear();
        for (const [memoryKey, memory] of previousMemories) memories.set(memoryKey, memory);
        throw error;
      }
      this.emit("memory:forgotten", { key, scope });
    }

    return deleted;
  }

  /**
   * Get memories relevant to a query (simple keyword matching)
   */
  getRelevantMemories(query: string, limit: number = 5): Memory[] {
    this.assertScopeReadable('project');
    this.assertScopeReadable('user');
    const queryLower = query.toLowerCase();
    // `"alpha ".split(/\s+/)` yields an empty word that every text "includes".
    const queryWords = queryLower.split(/\s+/).filter((word) => word.length > 0);

    const allMemories: Array<{ memory: Memory; scope: MemoryScope }> = [
      ...Array.from(this.projectMemories.values(), (memory) => ({ memory, scope: "project" as const })),
      ...Array.from(this.userMemories.values(), (memory) => ({ memory, scope: "user" as const })),
    ];

    // Score memories by relevance
    const scored = allMemories.map(({ memory, scope }) => {
      const textLower = `${memory.key} ${memory.value}`.toLowerCase();
      let score = 0;

      for (const word of queryWords) {
        if (textLower.includes(word)) {
          score += 1;
        }
      }

      // Boost by access count, among matches only: otherwise a memory recalled
      // once is returned (and reinforced again) for every unrelated query.
      if (score > 0) score += memory.accessCount * 0.1;

      return { memory, scope, score };
    });

    // Sort by score and return top results
    const top = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    // Retrieval-for-prompt counts as recall: reinforce the returned hits
    // (unlike getContextForPrompt, which renders everything indiscriminately).
    for (const { memory, scope } of top) {
      this.reinforce(memory, scope);
    }

    return top.map((s) => s.memory);
  }

  /**
   * Read-only enumeration of live memories (copies) for inspection tooling —
   * the Curator's dry-run forgetting scan reads through this instead of
   * poking the private maps. Does NOT reinforce (unlike getRelevantMemories).
   */
  listMemories(scope: MemoryScope): Memory[] {
    this.assertScopeReadable(scope);
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    return Array.from(memories.values()).map((m) => ({
      ...m,
      ...(m.tags ? { tags: [...m.tags] } : {}),
    }));
  }

  /** Guard the result, including model renames/omissions, rather than trusting DELETE alone. */
  private async guardReconciliation(previous: Map<string, Memory>, next: Map<string, Memory>, scope: MemoryScope, explicitKey?: string): Promise<void> {
    const removed: Memory[] = [];
    const protection = resolveForgettingConfig();
    for (const [key, memory] of previous) {
      const replacement = next.get(key);
      if (isProtectedMemory(memory, protection)) {
        if (key !== explicitKey || !replacement) next.set(key, memory);
        else next.set(key, { ...replacement, category: memory.category, tags: mergeMemoryTags(memory.tags, undefined, replacement.tags) });
      } else if (!replacement || replacement.value !== memory.value || replacement.category !== memory.category) {
        removed.push(memory);
      }
    }
    if (!removed.length) return;
    const archivePath = this.getArchivePath(scope);
    const now = new Date();
    const lines = removed.map(memory => {
      const tags = memory.tags?.length ? ` [${memory.tags.join(', ')}]` : '';
      const ageDays = Math.max(0, Math.round((now.getTime() - memory.createdAt.getTime()) / 86_400_000));
      return `- **${memory.key}** (${memory.category}${tags}, accessed ${memory.accessCount}×, age ${ageDays}d, retention 1.000${archiveAttribution(memory, this.config.provenanceEnabled)}): ${escapeArchiveValue(memory.value)}`;
    });
    // Same recoverable format as forgetting. Durable archive precedes deletion;
    // failures propagate to the caller's snapshot rollback/direct-write fallback.
    await withSessionLock(archivePath, async () => {
      let existing = '';
      try { existing = await fs.readFile(archivePath, 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      await writeFileAtomic(archivePath, `${existing}\n## Forgotten ${now.toISOString()}\n${lines.join('\n')}\n`, { mode: 0o600 });
    });
  }

  /**
   * Ebbinghaus forgetting pass (recoverable): memories whose retention decayed
   * below the threshold are appended to a sibling `*.archive.md`, then removed.
   * An archive write failure aborts the pass — we never drop what we could not
   * preserve. `preferences`/`decisions` and `pinned`-tagged entries never decay
   * (see memory-forgetting.ts).
   */
  async applyForgetting(
    scope: MemoryScope,
    options: { now?: Date; config?: Partial<ForgettingConfig> } = {},
  ): Promise<{ forgotten: ForgetCandidate[] }> {
    this.assertScopeReadable(scope);
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    const now = options.now ?? new Date();
    const candidates = decideForgets(memories.values(), now, options.config);
    if (candidates.length === 0) return { forgotten: [] };

    const archivePath = this.getArchivePath(scope);
    const lines = candidates.map((candidate) => {
      const memory = memories.get(candidate.key)!;
      const tags = memory.tags?.length ? ` [${memory.tags.join(", ")}]` : "";
      return (
        `- **${memory.key}** (${memory.category}${tags}, accessed ${memory.accessCount}×, ` +
        `age ${Math.round(candidate.ageDays)}d, retention ${candidate.retention.toFixed(3)}${archiveAttribution(memory, this.config.provenanceEnabled)}): ${escapeArchiveValue(memory.value)}`
      );
    });

    try {
      await fs.ensureDir(path.dirname(archivePath));
      // Same lock as the restore cleanup, whose read-modify-write would
      // otherwise drop a section appended between its read and its write.
      await withSessionLock(archivePath, () =>
        fs.appendFile(archivePath, `\n## Forgotten ${now.toISOString()}\n${lines.join("\n")}\n`),
      );
    } catch (err) {
      logger.warn(
        `[persistent-memory] forgetting aborted — archive write failed, keeping all ${scope} memories: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { forgotten: [] };
    }

    for (const candidate of candidates) {
      memories.delete(candidate.key);
    }
    await this.saveMemories(scope);
    for (const candidate of candidates) {
      this.emit("memory:forgotten", { key: candidate.key, scope, reason: "decay", retention: candidate.retention });
    }
    logger.info(
      `[persistent-memory] ${scope}: ${candidates.length} memories faded (archived to ${archivePath})`,
    );
    return { forgotten: candidates };
  }

  private getArchivePath(scope: MemoryScope): string {
    const filePath = scope === "project" ? this.config.projectMemoryPath : this.config.userMemoryPath;
    return filePath.replace(/\.md$/i, "") + ".archive.md";
  }

  /**
   * List the entries the forgetting pass archived (newest first). Parses the
   * `*.archive.md` sections written by applyForgetting():
   *   `## Forgotten <ISO>` then `- **key** (category[ [tags]], accessed N×,
   *   age Dd, retention R): value`.
   */
  async listArchived(scope?: MemoryScope): Promise<ArchivedMemory[]> {
    const scopes: MemoryScope[] = scope ? [scope] : ["project", "user"];
    const out: ArchivedMemory[] = [];
    for (const s of scopes) {
      const parsed = await this.parseArchive(s);
      out.push(...parsed.map(({ lineIndex: _lineIndex, rawLine: _rawLine, ...entry }) => entry));
    }
    return out.sort((a, b) => (a.forgottenAt < b.forgottenAt ? 1 : a.forgottenAt > b.forgottenAt ? -1 : 0));
  }

  /**
   * Restore a forgotten entry from the archive back into live memory — the
   * "recoverable" half of the Ebbinghaus pass. The LATEST archived version of
   * the key wins (project checked before user when no scope is given). The
   * critical action is the re-remember (restoring = re-learning: the curve
   * restarts fresh); on success the restored line is removed from the archive
   * (atomic rewrite, best-effort — a cleanup failure never undoes the restore).
   * Returns null when the key is not in the archive.
   */
  async restoreFromArchive(
    key: string,
    scope?: MemoryScope,
  ): Promise<{ result: MemoryWriteResult; restored: ArchivedMemory } | null> {
    const normalizedKey = key.trim();
    const scopes: MemoryScope[] = scope ? [scope] : ["project", "user"];
    for (const s of scopes) {
      const parsed = await this.parseArchive(s);
      const matches = parsed.filter((e) => e.key === normalizedKey);
      if (matches.length === 0) continue;
      // Latest version wins: sections are appended chronologically, so the
      // last file occurrence is the most recent forgetting of this key.
      const entry = matches[matches.length - 1]!;
      const result = await this.remember(entry.key, entry.value, {
        scope: s,
        category: entry.category,
        ...(entry.tags?.length ? { tags: entry.tags } : {}),
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.provenance ? { provenance: entry.provenance } : {}),
      });
      if (result.status === "stored" || result.status === "updated") {
        await this.verifyPersistedMemory(s, result.key, entry.value);
        await this.removeArchiveLine(s, entry.lineIndex, entry.rawLine);
        this.emit("memory:restored", { key: entry.key, scope: s });
      }
      const { lineIndex: _lineIndex, rawLine: _rawLine, ...restored } = entry;
      return { result, restored };
    }
    return null;
  }

  /** Re-read the live store before deleting the only archived copy. */
  private async verifyPersistedMemory(scope: MemoryScope, key: string, expectedValue: string): Promise<void> {
    const filePath = scope === 'project' ? this.config.projectMemoryPath : this.config.userMemoryPath;
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const persisted = this.parseMemoryFile(content).find((memory) => memory.key === key);
      if (persisted?.value === expectedValue) return;
    } catch (err) {
      logger.warn(
        `[persistent-memory] restored memory verification failed (${scope}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    throw new MemoryPersistenceError(
      scope,
      `Memory "${key}" was not durably persisted in the ${scope} store; archive left intact`,
    );
  }

  /** Parse one scope's archive file into entries carrying their raw line index. */
  private async parseArchive(scope: MemoryScope): Promise<Array<ArchivedMemory & { lineIndex: number; rawLine: string }>> {
    const archivePath = this.getArchivePath(scope);
    let content: string;
    try {
      content = await fs.readFile(archivePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      const reason = err instanceof Error ? err.message : String(err);
      logger.warn(`[persistent-memory] ${scope} memory archive is unreadable: ${reason}`);
      throw new MemoryPersistenceError(
        scope,
        `${scope} memory archive is unreadable (${reason}); it is not empty`,
      );
    }
    const entries: Array<ArchivedMemory & { lineIndex: number; rawLine: string }> = [];
    let forgottenAt = "";
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const section = line.match(/^## Forgotten (.+)$/);
      if (section) {
        forgottenAt = section[1]!.trim();
        continue;
      }
      const entry = line.match(
        /^- \*\*(.+?)\*\* \((\w+)(?: \[([^\n]*?)\])?, accessed \d+×, age \d+d, retention [\d.]+(?:, attribution ([A-Za-z0-9_-]+))?\): ([^\n]*)$/,
      );
      if (!entry) continue;
      const [, entryKey, rawCategory, rawTags, encodedAttribution, value] = entry;
      if (entryKey === undefined || value === undefined) continue;
      const category: MemoryCategory = (
        ["project", "preferences", "decisions", "patterns", "context", "custom"] as const
      ).includes(rawCategory as MemoryCategory)
        ? (rawCategory as MemoryCategory)
        : "custom";
      const tags = rawTags
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      let attribution: { kind?: MemoryKind; provenance?: MemoryProvenance } = {};
      if (encodedAttribution && encodedAttribution.length <= 4096) {
        try {
          const decoded: unknown = JSON.parse(Buffer.from(encodedAttribution, 'base64url').toString('utf8'));
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            const value = decoded as { kind?: unknown; provenance?: MemoryProvenance };
            if (value.kind === 'preference' || value.kind === 'observation'
              || value.kind === 'hypothesis' || value.kind === 'report') attribution.kind = value.kind;
            attribution.provenance = normalizeProvenance(value.provenance);
          }
        } catch { /* A damaged annotation never discards the archived value. */ }
      }
      entries.push({
        key: entryKey,
        value: unescapeArchiveValue(value),
        category,
        ...(tags?.length ? { tags } : {}),
        forgottenAt,
        scope,
        ...attribution,
        lineIndex: i,
        rawLine: line,
      });
    }
    return entries;
  }

  /** Drop one restored line from the archive (and any now-empty section), atomically. */
  private async removeArchiveLine(scope: MemoryScope, lineIndex: number, rawLine: string): Promise<void> {
    const archivePath = this.getArchivePath(scope);
    try {
      // The index was computed when the archive was parsed; a concurrent
      // restore or forgetting pass may have shifted the lines since. Re-read
      // under the archive lock and remove the line by content, never blindly.
      await withSessionLock(archivePath, async () => {
        const lines = (await fs.readFile(archivePath, "utf-8")).split("\n");
        const target = lines[lineIndex] === rawLine ? lineIndex : lines.lastIndexOf(rawLine);
        if (target < 0) return; // already removed by a concurrent restore
        lines.splice(target, 1);
        // Remove sections left with no entry lines before the next section.
        const cleaned: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (/^## Forgotten /.test(line)) {
            let j = i + 1;
            let hasEntry = false;
            while (j < lines.length && !/^## Forgotten /.test(lines[j]!)) {
              if (lines[j]!.startsWith("- ")) hasEntry = true;
              j++;
            }
            if (!hasEntry) {
              i = j - 1; // skip the empty section (header + blank filler)
              continue;
            }
          }
          cleaned.push(line);
        }
        await writeFileAtomic(archivePath, cleaned.join("\n"), { mode: 0o600 });
      });
    } catch (err) {
      logger.warn(
        `[persistent-memory] archive cleanup after restore failed (restore itself succeeded): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Get all memories for a category
   */
  getByCategory(category: MemoryCategory, scope?: "project" | "user"): Memory[] {
    if (scope) {
      this.assertScopeReadable(scope);
    } else {
      this.assertScopeReadable('project');
      this.assertScopeReadable('user');
    }
    const memories: Memory[] = [];

    if (!scope || scope === "project") {
      for (const memory of this.projectMemories.values()) {
        if (memory.category === category) {
          memories.push(memory);
        }
      }
    }

    if (!scope || scope === "user") {
      for (const memory of this.userMemories.values()) {
        if (memory.category === category) {
          memories.push(memory);
        }
      }
    }

    return memories;
  }

  /**
   * Clear old memories
   */
  async forgetOlderThan(
    days: number,
    scope: "project" | "user" = "project",
    category?: string,
  ): Promise<number> {
    this.assertScopeReadable(scope);
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const forgettingConfig = resolveForgettingConfig();
    let count = 0;

    for (const [key, memory] of memories) {
      if (category && memory.category !== category) continue;
      if (memory.updatedAt < cutoff && !isProtectedMemory(memory, forgettingConfig)) {
        memories.delete(key);
        count++;
      }
    }

    if (count > 0) {
      await this.saveMemories(scope);
    }

    return count;
  }

  /**
   * Save memories to file
   */
  private async saveMemories(scope: "project" | "user"): Promise<void> {
    const memories = scope === "project" ? this.projectMemories : this.userMemories;
    const filePath = scope === "project"
      ? this.config.projectMemoryPath
      : this.config.userMemoryPath;

    // Garde anti-amnésie (audit 2026-09-02) : si le dernier chargement a
    // échoué autrement que par ENOENT, ce Map ne reflète PAS le fichier.
    // On retente un load (fusion : les entrées en RAM, plus récentes,
    // gagnent) ; si le fichier reste illisible, on refuse d'écraser —
    // fail-closed, comme l'archive de l'oubli.
    if (this.degradedScopes.has(scope)) {
      const ramSnapshot = cloneMemoryMap(memories);
      await this.loadMemories(scope);
      if (this.degradedScopes.has(scope)) {
        logger.warn(
          `[persistent-memory] ${scope} memory file is still unreadable — skipping save to avoid overwriting history`,
        );
        throw new MemoryPersistenceError(scope);
      }
      for (const [key, memory] of ramSnapshot) {
        memories.set(key, memory);
      }
    }

    await withSessionLock(filePath, async () => {
      const diskMemories = new Map<string, Memory>();
      try {
        const diskContent = await fs.readFile(filePath, "utf-8");
        const detailed = this.parseMemoryFileDetailed(diskContent);
        this.assertRecoverableMemoryFile(diskContent, detailed);
        for (const memory of detailed.memories) diskMemories.set(memory.key, memory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw new MemoryPersistenceError(
            scope,
            `could not reload ${scope} memory before save: ${(error as Error)?.message ?? String(error)}`,
          );
        }
      }

      const persistedSnapshot = this.persistedMemorySnapshots.get(scope) ?? new Map();
      const mergedMemories = mergeMemoryMaps(diskMemories, memories, persistedSnapshot);
      memories.clear();
      for (const [key, memory] of mergedMemories) memories.set(key, memory);

      // Group by category
      const byCategory = new Map<MemoryCategory, Memory[]>();
      for (const memory of memories.values()) {
        const list = byCategory.get(memory.category) || [];
        list.push(memory);
        byCategory.set(memory.category, list);
      }

    // Generate markdown
    let content = `# Code Buddy Memory\n\n`;
    content += `This file stores persistent memory for the Code Buddy agent.\n`;
    content += `It is automatically managed but can be manually edited.\n\n`;

    const categoryNames: Record<MemoryCategory, string> = {
      project: "Project Context",
      preferences: "User Preferences",
      decisions: "Decisions",
      patterns: "Patterns",
      context: "Context",
      custom: "Custom",
    };

    for (const [category, name] of Object.entries(categoryNames)) {
      content += `## ${name}\n`;
      const categoryMemories = byCategory.get(category as MemoryCategory) || [];

      if (categoryMemories.length === 0) {
        content += `<!-- No memories in this category -->\n`;
      } else {
        for (const memory of categoryMemories) {
          // Prefix continuation lines with an explicit transport marker so
          // their original indentation and literal metadata-like text survive
          // a reload. `  |` also encodes an empty internal line as `  |\n`.
          const [first = '', ...rest] = memory.value.split('\n');
          content += `- **${memory.key}**: ${first}\n`;
          for (const cont of rest) {
            content += `  |${cont}\n`;
          }
          if (memory.tags && memory.tags.length > 0) {
            content += `  Tags: ${memory.tags.join(", ").replace(/[\r\n\u2028\u2029]+/g, " ")}\n`;
          }
          content += `${renderMemoryMeta(memory, this.config.provenanceEnabled)}\n`;
        }
      }
      content += `\n`;
    }

    content += `---\n`;
    content += `*Last updated: ${new Date().toISOString()}*\n`;

    try {
      const hooksManager = getHooksManager();
      const results = await hooksManager.executeHooks("before-memory-write", {
        file: filePath,
        content: content,
      });

      let abort = false;
      let modifiedContent = content;

      for (const res of results) {
        if (res.abort) {
          abort = true;
        }
        if (res.modified?.content !== undefined) {
          modifiedContent = res.modified.content;
        }
      }

      if (abort) {
        return;
      }
      content = modifiedContent;
    } catch (_err) {
      // Ignored
    }

      await fs.ensureDir(path.dirname(filePath));
      await writeFileAtomic(filePath, content, { mode: 0o600 });
      this.persistedMemorySnapshots.set(scope, cloneMemoryMap(memories));
    });
  }

  /**
   * Get context string for system prompt
   */
  getContextForPrompt(): string {
    const snapshot = this.getHermesSnapshotForPrompt();
    if (!snapshot) return "";
    return `--- PERSISTENT MEMORY ---\n${snapshot}\n--- END MEMORY ---\n`;
  }

  getHermesSnapshotForPrompt(): string {
    if (this.degradedScopes.size > 0) {
      const details = Array.from(this.degradedScopes, ([scope, reason]) => `${scope}: ${reason}`).join('; ');
      return `<memory-store-error>MEMORY STORE ERROR: ${details}. The affected store is unavailable, not empty; do not infer that memories are absent.</memory-store-error>`;
    }
    const sections: string[] = [];
    const projectEntries = this.config.provenanceEnabled
      ? this.renderAttributedEntries(this.projectMemories) : this.renderScopeEntries(this.projectMemories);
    const userEntries = this.config.provenanceEnabled
      ? this.renderAttributedEntries(this.userMemories) : this.renderScopeEntries(this.userMemories);

    if (projectEntries) {
      const usage = this.getMemoryUsage('project');
      sections.push(this.renderHermesMemorySection(
        'MEMORY (project notes)',
        usage,
        projectEntries,
      ));
    }

    if (userEntries) {
      const usage = this.getMemoryUsage('user');
      sections.push(this.renderHermesMemorySection(
        'USER (profile and preferences)',
        usage,
        userEntries,
      ));
    }

    return sections.join('\n\n');
  }

  private renderHermesMemorySection(title: string, usage: MemoryUsage, entries: string): string {
    const width = 46;
    const bar = '═'.repeat(width);
    return [
      bar,
      `${title} [${usage.percent}% - ${usage.used}/${usage.limit} chars]`,
      bar,
      entries,
    ].join('\n');
  }

  /**
   * Auto-capture important information from conversation
   */
  async autoCapture(message: string, response: string): Promise<void> {
    if (!this.config.autoCapture) return;

    const beforeCapture = cloneMemoryMap(this.projectMemories);
    try {
      const { FactsMemoryService } = await import('./facts-memory.js');
      const service = new FactsMemoryService();

      if (!(await service.isAvailable())) {
        throw new Error("FactsMemoryService is not available (running in tests or offline)");
      }

      // 1. Get current facts from project memories
      const currentProjectFacts: Fact[] = Array.from(this.projectMemories.entries()).map(([key, memory]) => ({
        category: mapMemoryCategoryToFactCategory(memory.category),
        text: `${key}: ${memory.value}`,
        source: memory.tags?.join(', ') || 'persistent-memory',
        updatedAt: memory.updatedAt
      }));

      // 2. Extract facts from the conversation turn
      // Only user-authored text is eligible for durable facts. The assistant's
      // response may contain hypotheses or hallucinations, so it must never
      // become evidence for the persistent memory store.
      const extractedFacts = await service.extractFacts(`User: ${message}`);
      if (extractedFacts.length === 0) return;

      // 3. Reconcile facts
      const reconciledFacts = await service.reconcileFacts(currentProjectFacts, extractedFacts);

      // 4. Update project memories with reconciled facts (preserving each
      // surviving key's recall-reinforcement metadata).
      const priorProjectMemories = new Map(this.projectMemories);
      this.projectMemories.clear();
      for (const fact of reconciledFacts) {
        let key = `fact-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        let value = fact.text;
        const parsed = parseReconciledFactText(fact.text);
        if (parsed) {
          key = parsed.key;
          value = parsed.value;
        }

        const prior = priorProjectMemories.get(key);
        // Same check as remember(): a new or rewritten fact that fails it is
        // dropped, and the value already held under this key stays.
        if (prior?.value !== value) {
          try {
            this.assertMemoryWriteSafe(key, value);
          } catch (error) {
            if (!(error instanceof MemoryWriteRejectedError)) throw error;
            logger.warn(`[FactsMemory] Extracted fact not stored: ${error.message}`);
            if (prior) this.projectMemories.set(key, prior);
            continue;
          }
        }
        this.projectMemories.set(key, {
          key,
          value,
          category: mapFactCategoryToMemoryCategory(fact.category),
          createdAt: prior?.createdAt || fact.updatedAt || new Date(),
          updatedAt: fact.updatedAt || new Date(),
          ...(prior?.lastAccessedAt ? { lastAccessedAt: prior.lastAccessedAt } : {}),
          accessCount: prior?.accessCount || 0,
          tags: mergeMemoryTags(prior?.tags, fact.source, ['auto-captured']),
          ...(this.config.provenanceEnabled ? {
            kind: prior?.value === value ? prior.kind ?? 'hypothesis' : 'hypothesis',
            provenance: prior?.value === value ? prior.provenance ?? {} : {},
          } : {})
        });
      }

      await this.guardReconciliation(priorProjectMemories, this.projectMemories, 'project');
      this.assertScopeWithinLimit('project');
      await this.saveMemories("project");
    } catch (err) {
      this.projectMemories.clear();
      for (const [key, memory] of beforeCapture) this.projectMemories.set(key, memory);
      const reason = err instanceof Error ? err.message : String(err);
      if (err instanceof FactsExtractionError) {
        logger.warn(`[FactsMemory] Failed to autoCapture facts: ${reason}`);
        return;
      }
      logger.warn(`[FactsMemory] Failed to autoCapture facts, falling back to pattern matching: ${reason}`);
      // Fallback: Detect project context
      const projectPatterns = [
        /this (?:is|project) (?:a|an) ([^.]+)/i,
        /using ([^,.]+ (?:framework|library|stack))/i,
        /the (?:main|entry) (?:file|point) is ([^\s]+)/i,
      ];

      for (const pattern of projectPatterns) {
        const match = message.match(pattern);
        if (match) {
          await this.remember(`auto-${Date.now()}`, match[0], {
            category: "project",
            tags: ["auto-captured"],
          });
        }
      }

      // Detect preferences
      const prefPatterns = [
        /(?:i |we )prefer ([^.]+)/i,
        /(?:i |we )(?:(?:always|never) (?:use|choose|write|format|keep|avoid|run|work with) )([^.]+)/i,
        /use ([^.]+) (?:style|convention|format)/i,
      ];

      for (const pattern of prefPatterns) {
        const match = message.match(pattern);
        if (match) {
          await this.remember(`pref-${Date.now()}`, match[0], {
            category: "preferences",
            tags: ["auto-captured"],
          });
        }
      }

      // Detect decisions
      const decisionPatterns = [
        /(?:decided|choosing|going with) ([^.]+)/i,
        /(?:will|should) use ([^.]+) (?:for|because)/i,
      ];

      for (const pattern of decisionPatterns) {
        const match = message.match(pattern);
        if (match) {
          await this.remember(`decision-${Date.now()}`, match[0], {
            category: "decisions",
            tags: ["auto-captured"],
          });
        }
      }
    }
  }

  /**
   * Return memories sorted by `updatedAt` descending. Decorates each entry
   * with its scope so callers can render where it lives without re-querying.
   *
   * Powers `/memory recent [N] [scope?]` — the UX surface for the LLM's
   * auto-memory writeback (system-prompt directive shipped 2026-05-03).
   * The Map preserves insertion order, but we must sort by mtime explicitly
   * because manual `/memory remember` and auto-saves from the LLM can
   * arrive out of order.
   */
  getRecentMemories(
    limit = 10,
    scope?: "project" | "user"
  ): Array<Memory & { scope: "project" | "user" }> {
    if (scope) {
      this.assertScopeReadable(scope);
    } else {
      this.assertScopeReadable('project');
      this.assertScopeReadable('user');
    }
    const all: Array<Memory & { scope: "project" | "user" }> = [];
    if (!scope || scope === "project") {
      for (const m of this.projectMemories.values()) {
        all.push({ ...m, scope: "project" });
      }
    }
    if (!scope || scope === "user") {
      for (const m of this.userMemories.values()) {
        all.push({ ...m, scope: "user" });
      }
    }
    return all
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, Math.max(0, limit));
  }

  /**
   * Format memories for display
   */
  formatMemories(scope?: "project" | "user"): string {
    if (scope) {
      this.assertScopeReadable(scope);
    } else {
      this.assertScopeReadable('project');
      this.assertScopeReadable('user');
    }
    let output = `\n🧠 Persistent Memory\n${"═".repeat(50)}\n\n`;

    const formatScope = (name: string, memories: Map<string, Memory>, memoryScope: MemoryScope) => {
      const usage = this.getMemoryUsage(memoryScope);
      output += `📁 ${name}\n`;
      output += `   Capacity: ${usage.used}/${usage.limit} chars (${usage.percent}%)\n`;
      if (memories.size === 0) {
        output += `   (empty)\n`;
      } else {
        for (const [key, memory] of memories) {
          const preview = memory.value.slice(0, 50) + (memory.value.length > 50 ? '...' : '');
          output += this.config.provenanceEnabled
            ? `   • ${this.formatMemoryForPrompt({ ...memory, value: preview })}\n`
            : `   • ${key}: ${preview}\n`;
          output += `     Category: ${memory.category} | Accessed: ${memory.accessCount}x\n`;
        }
      }
      output += `\n`;
    };

    if (!scope || scope === "project") {
      formatScope("Project Memory", this.projectMemories, 'project');
    }
    if (!scope || scope === "user") {
      formatScope("User Memory", this.userMemories, 'user');
    }

    output += `${"═".repeat(50)}\n`;
    output += `💡 Commands: /remember <key> <value>, /memory replace <key> <value>, /memory recall <key>, /memory forget <key>\n`;

    return output;
  }

  getStats(): { project: number; user: number; total: number } {
    this.assertScopeReadable('project');
    this.assertScopeReadable('user');
    return {
      project: this.projectMemories.size,
      user: this.userMemories.size,
      total: this.projectMemories.size + this.userMemories.size,
    };
  }

  private assertScopeReadable(scope: MemoryScope): void {
    const reason = this.degradedScopes.get(scope);
    if (!reason) return;
    throw new MemoryPersistenceError(
      scope,
      `${scope} memory store is unreadable or unavailable (${reason}); it is not an empty store`,
    );
  }
}

const ARCHIVE_ESCAPED_VALUE_PREFIX = "@codebuddy-escaped-v1:";

function escapeArchiveValue(value: string): string {
  return ARCHIVE_ESCAPED_VALUE_PREFIX + value.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n");
}

/** Decode backslash/newline escapes in one pass so a literal `\\n` stays literal. */
function unescapeArchiveValue(value: string): string {
  if (!value.startsWith(ARCHIVE_ESCAPED_VALUE_PREFIX)) return value;
  return value
    .slice(ARCHIVE_ESCAPED_VALUE_PREFIX.length)
    .replace(/\\(\\|n)/g, (_match, escaped: string) => escaped === "n" ? "\n" : "\\");
}

// A project manager is shared by its tools, prompt reader and review queue.
const memoryManagers = new Map<string, PersistentMemoryManager>();

export function getMemoryManager(
  config?: Partial<MemoryConfig>,
  botId?: string,
  cwd: string = process.cwd(),
): PersistentMemoryManager {
  const root = path.resolve(cwd);
  // Bot memory deliberately remains per-bot (historical channel contract).
  const key = botId ? `bot:${botId}` : `project:${root}`;
  let manager = memoryManagers.get(key);
  if (!manager) {
    const botDir = botId ? getCodeBuddyPath('bots', botId) : undefined;
    manager = new PersistentMemoryManager({
      projectMemoryPath: path.join(root, '.codebuddy', 'CODEBUDDY_MEMORY.md'),
      ...config,
      ...(botDir ? {
        userMemoryPath: path.join(botDir, 'memory.md'),
        projectMemoryPath: path.join(botDir, 'CODEBUDDY_MEMORY.md'),
      } : {}),
    });
    memoryManagers.set(key, manager);
  }
  return manager;
}

export function resetMemoryManagerForTests(): void {
  memoryManagers.clear();
}

export async function initializeMemory(config?: Partial<MemoryConfig>, cwd?: string): Promise<PersistentMemoryManager> {
  const manager = getMemoryManager(config, undefined, cwd);
  await manager.initialize();
  return manager;
}
