/**
 * Database Manager
 *
 * Central SQLite database manager for code-buddy.
 * Handles connection, migrations, and provides access to repositories.
 */

import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { SCHEMA_VERSION, MIGRATIONS } from './schema.js';
import { loadBetterSqlite3, normalizeOptionalSqliteError } from './optional-sqlite.js';
import { logger } from '../utils/logger.js';
import { TypedEventEmitter, DatabaseEvents } from '../events/index.js';
import { getDatabasePath } from '../utils/codebuddy-home.js';

// ============================================================================
// Types
// ============================================================================

export interface DatabaseConfig {
  dbPath?: string;
  inMemory?: boolean;
  verbose?: boolean;
  walMode?: boolean;
}

export interface DatabaseStats {
  version: number;
  size: number;
  tables: string[];
  memoriesCount: number;
  sessionsCount: number;
  embeddingsCount: number;
  cacheSize: number;
}

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_CONFIG: DatabaseConfig = {
  inMemory: false,
  verbose: false,
  walMode: true,
};

const WAL_WAIT_MS = 5_000;

/**
 * SQLite does not apply busy_timeout to the switch to WAL: processes opening a
 * new database together would fail at once instead of waiting for each other.
 * SQLite's own wait would also block the process: it is off here, so that
 * `check` can stop the wait.
 */
async function enableWal(db: Database.Database, check: () => void): Promise<void> {
  const deadline = Date.now() + WAL_WAIT_MS;
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      const busy = String((error as { code?: unknown }).code).startsWith('SQLITE_BUSY');
      if (!busy || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
      check();
    }
  }
}

/**
 * Before migrations ran in a transaction, an interrupted version 2 left its new
 * column without its version number, and every later start failed on it.
 */
function withoutAppliedColumn(db: Database.Database, migration: string): string {
  return migration.replace(/^ALTER TABLE (\w+) ADD COLUMN (\w+) [^;]*;/gm, (statement, table: string, column: string) =>
    db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) ? '' : statement);
}

// ============================================================================
// Database Manager
// ============================================================================

/**
 * Database Manager
 *
 * Uses TypedEventEmitter for type-safe event handling.
 * Emits events: db:initialized, db:error, db:migration, db:vacuum,
 * db:backup, db:closed, db:cleared
 */
export class DatabaseManager extends TypedEventEmitter<DatabaseEvents> {
  private db: Database.Database | null = null;
  private config: DatabaseConfig;
  private initialized: boolean = false;
  /** Shared by concurrent callers: opening waits for other processes. */
  private opening: Promise<void> | null = null;
  /** Number of `close()` calls: a start that sees it change stops. */
  private closings = 0;

  constructor(config: Partial<DatabaseConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, dbPath: getDatabasePath(), ...config };
  }

  /**
   * Emit both typed db:* events and legacy event names for backwards compatibility.
   */
  private emitWithLegacy<K extends keyof DatabaseEvents>(
    typedEvent: K,
    legacyEvent: string,
    payload: Omit<DatabaseEvents[K], 'type' | 'timestamp'>
  ): void {
    this.emit(typedEvent, payload);
    (this as unknown as { emit: (event: string, data: unknown) => boolean }).emit(legacyEvent, payload);
  }

  /**
   * Initialize the database connection and run migrations
   */
  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.opening) return this.opening;
    const opening = this.open().finally(() => { if (this.opening === opening) this.opening = null; });
    this.opening = opening;
    return opening;
  }

  /** `this.db` is set once the connection is ready, unless `close()` was called meanwhile. */
  private async open(): Promise<void> {
    const closings = this.closings;
    let db: Database.Database | undefined;
    const stopIfClosed = () => {
      if (closings !== this.closings) throw new Error('Database closed before it was ready.');
    };

    try {
      // Ensure directory exists
      if (!this.config.inMemory && this.config.dbPath) {
        const dir = path.dirname(this.config.dbPath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      }

      // Open database
      const dbPath = this.config.inMemory ? ':memory:' : this.config.dbPath!;
      const DatabaseConstructor = await loadBetterSqlite3();
      stopIfClosed();
      db = new DatabaseConstructor(dbPath, {
        timeout: 0, // busy_timeout is set below, after the switch to WAL
        verbose: this.config.verbose ? (msg: unknown) => logger.debug(String(msg)) : undefined,
      });

      // Enable WAL mode for better concurrency
      if (this.config.walMode && !this.config.inMemory) {
        await enableWal(db, stopIfClosed);
        stopIfClosed();
      }

      // Under WAL, a concurrent writer of the same user (two CLI processes, a
      // background sync) is waited for, instead of failing with SQLITE_BUSY.
      db.pragma('busy_timeout = 5000');

      // Performance optimizations
      db.pragma('synchronous = NORMAL');
      db.pragma('cache_size = 10000');
      db.pragma('temp_store = MEMORY');

      // Integrity (F29):
      //   foreign_keys = ON — SQLite ships with FK enforcement OFF by
      //     default, which silently breaks every `REFERENCES … ON DELETE
      //     CASCADE` declared in the schema (orphans accumulate when a
      //     session is removed, etc.). Must be set per connection.
      db.pragma('foreign_keys = ON');

      // Run migrations
      this.runMigrations(db);
      stopIfClosed();

      this.db = db;
      this.initialized = true;
      this.emitWithLegacy('db:initialized', 'initialized', {});

    } catch (error) {
      const normalizedError = normalizeOptionalSqliteError(error);
      db?.close();
      if (closings !== this.closings) throw normalizedError;
      this.emitWithLegacy('db:error', 'error', {
        error: normalizedError,
      });
      throw normalizedError;
    }
  }

  /**
   * Run database migrations
   */
  private runMigrations(db: Database.Database): void {
    const readVersion = (): number => {
      try {
        const row = db.prepare(
          'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1'
        ).get() as { version: number } | undefined;
        return row?.version ?? 0;
      } catch (error) {
        if (/no such table/.test(String(error))) return 0;
        throw error;
      }
    };

    // One transaction per version: an interrupted migration leaves nothing
    // behind, and a second process waits (busy_timeout), then reads the version
    // again and finds the work done.
    for (let version = readVersion() + 1; version <= SCHEMA_VERSION; version++) {
      const migration = MIGRATIONS[version];
      if (!migration) continue;
      let applied = false;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (readVersion() < version) {
          db.exec(withoutAppliedColumn(db, migration));
          db.prepare(
            'INSERT INTO schema_version (version) VALUES (?)'
          ).run(version);
          applied = true;
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.inTransaction) db.exec('ROLLBACK');
        throw error;
      }
      if (applied) this.emitWithLegacy('db:migration', 'migration', { version, applied: true });
    }
  }

  /**
   * Get the database instance
   */
  getDatabase(): Database.Database {
    if (!this.db) {
      throw new Error('Database not initialized. Call initialize() first.');
    }
    return this.db;
  }

  /**
   * Check if database is initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }

  /**
   * Get database statistics
   */
  getDatabaseStats(): DatabaseStats {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');

    const version = (this.db.prepare(
      'SELECT version FROM schema_version ORDER BY version DESC LIMIT 1'
    ).get() as { version: number } | undefined)?.version || 0;

    const tables = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    ).all() as { name: string }[];

    const memoriesCount = (this.db.prepare(
      'SELECT COUNT(*) as count FROM memories'
    ).get() as { count: number }).count;

    const sessionsCount = (this.db.prepare(
      'SELECT COUNT(*) as count FROM sessions'
    ).get() as { count: number }).count;

    const embeddingsCount = (this.db.prepare(
      'SELECT COUNT(*) as count FROM code_embeddings'
    ).get() as { count: number }).count;

    const cacheSize = (this.db.prepare(
      'SELECT COUNT(*) as count FROM cache'
    ).get() as { count: number }).count;

    // Get file size
    let size = 0;
    if (!this.config.inMemory && this.config.dbPath && fs.existsSync(this.config.dbPath)) {
      size = fs.statSync(this.config.dbPath).size;
    }

    return {
      version,
      size,
      tables: tables.map(t => t.name),
      memoriesCount,
      sessionsCount,
      embeddingsCount,
      cacheSize,
    };
  }

  /**
   * Format stats for display
   */
  formatStats(): string {
    const stats = this.getDatabaseStats();
    const sizeKB = (stats.size / 1024).toFixed(1);
    const sizeMB = (stats.size / 1024 / 1024).toFixed(2);

    return `
Database Statistics
${'═'.repeat(40)}

Version: ${stats.version}
Size: ${stats.size < 1024 * 1024 ? `${sizeKB} KB` : `${sizeMB} MB`}
Path: ${this.config.dbPath || ':memory:'}

Tables (${stats.tables.length}):
${stats.tables.map(t => `  • ${t}`).join('\n')}

Data:
  • Memories: ${stats.memoriesCount.toLocaleString()}
  • Sessions: ${stats.sessionsCount.toLocaleString()}
  • Code Embeddings: ${stats.embeddingsCount.toLocaleString()}
  • Cache Entries: ${stats.cacheSize.toLocaleString()}
`.trim();
  }

  /**
   * Execute a raw SQL query
   */
  exec(sql: string): void {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');
    this.db.exec(sql);
  }

  /**
   * Prepare a statement
   */
  prepare(sql: string): Database.Statement {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');
    return this.db.prepare(sql);
  }

  /**
   * Run in a transaction
   */
  transaction<T>(fn: () => T): T {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');
    return this.db.transaction(fn)();
  }

  /**
   * Vacuum the database to reclaim space
   */
  vacuum(): void {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');
    this.db.exec('VACUUM');
    this.emitWithLegacy('db:vacuum', 'vacuum', {});
  }

  /**
   * Backup the database to a file
   */
  async backup(destPath: string): Promise<void> {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');

    return new Promise((resolve, reject) => {
      this.db!.backup(destPath)
        .then(() => {
          this.emitWithLegacy('db:backup', 'backup', { path: destPath });
          resolve();
        })
        .catch(reject);
    });
  }

  /**
   * Close the database connection
   */
  close(): void {
    this.closings++;
    this.opening = null;
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initialized = false;
      this.emitWithLegacy('db:closed', 'closed', {});
    }
  }

  /**
   * Clear all data (dangerous!)
   */
  clearAll(): void {
    if (!this.db) throw new Error('Database not initialized. Call initialize() before performing database operations.');

    const tables = [
      'memories', 'messages', 'sessions', 'code_embeddings',
      'tool_stats', 'repair_learning', 'analytics', 'conventions',
      'checkpoint_files', 'checkpoints', 'cache'
    ];

    this.transaction(() => {
      for (const table of tables) {
        this.db!.exec(`DELETE FROM ${table}`);
      }
    });

    this.emitWithLegacy('db:cleared', 'cleared', {});
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let instance: DatabaseManager | null = null;

export function getDatabaseManager(config?: Partial<DatabaseConfig>): DatabaseManager {
  if (!instance) {
    instance = new DatabaseManager(config);
  }
  return instance;
}

export async function initializeDatabase(config?: Partial<DatabaseConfig>): Promise<DatabaseManager> {
  const manager = getDatabaseManager(config);
  if (!manager.isInitialized()) {
    await manager.initialize();
  }
  return manager;
}

export function resetDatabaseManager(): void {
  if (instance) {
    instance.close();
    instance = null;
  }
}
