import { importedHostRefusal } from '../security/imported-skill-host.js';
/**
 * buddy-memory client — a long-running sidecar bridge to the Rust CKG engine
 * (github.com/phuetz/buddy-memory). Spawns `buddy-memory serve --ledger <path>` once and talks
 * newline-delimited JSON-RPC over stdio (request `{id,method,params}` → response `{id,result|error}`),
 * mirroring the buddy-sense sidecar pattern.
 *
 * NEVER-THROWS at the boundary: if the binary is missing or the engine dies, `available()` goes
 * false and callers fall back to the in-process TypeScript CKG. The engine shares the SAME ledger
 * file as the TS implementation, so switching engines is seamless and cross-process-safe.
 *
 * @module memory/buddy-memory-client
 */

import { spawn, type ChildProcessByStdio } from 'child_process';
import type { Readable, Writable } from 'stream';
import { existsSync } from 'fs';
import { isExecutableFile } from '../utils/command-exists.js';
import { createInterface, type Interface } from 'readline';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { redactSecrets } from '../fleet/privacy-lint.js';
import { redactRememberInput } from './ckg-redaction.js';
import { buddyMemoryEmbedModelPath } from './ckg-engine-policy.js';

/** Methods whose persisted remember fields must be secret-redacted before reaching the engine. */
const WRITE_METHODS = new Set(['remember', 'ingest', 'ingestPublication']);

/** Repo root derived from this module (<root>/src/memory or <root>/dist/memory → <root>). */
function repoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/**
 * Cargo's output name on this platform. A binary built for the other platform
 * cannot be spawned here, so it is never selected: on Windows only the .exe,
 * elsewhere only the unsuffixed name, in every location.
 */
function nativeBinaryName(): string {
  return process.platform === 'win32' ? 'buddy-memory.exe' : 'buddy-memory';
}

/** On-disk binary only (no PATH fallback). Used by the Phase-4 auto-default. */
export function resolveBuddyMemoryBin(targetRoots: readonly string[] = [
  join(repoRoot(), 'buddy-memory', 'target'),
]): string | null {
  const env = process.env.CODEBUDDY_BUDDY_MEMORY_BIN;
  if (env && existsSync(env)) return env;
  // Prefer the bundled in-tree sidecar (like buddy-sense). External installs use CODEBUDDY_BUDDY_MEMORY_BIN or PATH.
  const name = nativeBinaryName();
  for (const root of targetRoots) {
    for (const sub of ['release', 'debug']) {
      const p = join(root, sub, name);
      if (isExecutableFile(p)) return p;
    }
  }
  return null;
}

function resolveBin(): string | null {
  return resolveBuddyMemoryBin() ?? 'buddy-memory'; // PATH; spawn error → unavailable (graceful)
}

export interface BuddyMemoryClientOptions {
  ledgerPath: string;
  agentId?: string;
  callTimeoutMs?: number;
}

export class BuddyMemoryClient {
  private readonly ledgerPath: string;
  private readonly agentId: string | undefined;
  private readonly callTimeoutMs: number;
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private rl: Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private dead = false;

  constructor(options: BuddyMemoryClientOptions) {
    this.ledgerPath = options.ledgerPath;
    this.agentId = options.agentId;
    this.callTimeoutMs = options.callTimeoutMs ?? 15_000;
  }

  /** True once the engine process is spawned and alive. Lazily spawns on first check. */
  available(): boolean {
    if (this.dead || importedHostRefusal()) return false;
    if (!this.child) this.ensureSpawned();
    return !this.dead && this.child !== null;
  }

  private ensureSpawned(): void {
    if (this.child || this.dead || importedHostRefusal()) return;
    const bin = resolveBin();
    if (!bin) {
      this.dead = true;
      return;
    }
    const args = ['serve', '--ledger', this.ledgerPath];
    if (this.agentId) args.push('--agent', this.agentId);
    try {
      // The engine only reads HOME: give it the model path this side resolved.
      this.child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, BUDDY_MEMORY_EMBED_MODEL: buddyMemoryEmbedModelPath() },
      });
    } catch (err) {
      logger.debug(`[buddy-memory] spawn failed: ${msg(err)}`);
      this.dead = true;
      return;
    }
    this.child.on('error', (err) => {
      logger.debug(`[buddy-memory] process error: ${msg(err)}`);
      this.fail();
    });
    this.child.stdin.on('error', () => this.fail());
    this.child.stdout.on('error', () => this.fail());
    this.child.on('exit', () => this.fail());
    // Le sidecar ne doit JAMAIS retenir le processus hôte : enfant et pipes sont « unref ».
    // Une requête en cours reste protégée par son minuteur d'expiration (non unref, voir
    // call()), qui garde la boucle d'événements vivante jusqu'à la réponse ou l'expiration.
    this.child.unref();
    (this.child.stdin as unknown as { unref?: () => void }).unref?.();
    (this.child.stdout as unknown as { unref?: () => void }).unref?.();
    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => this.onLine(line));
  }

  private fail(): void {
    this.dead = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('buddy-memory engine unavailable'));
    }
    this.pending.clear();
    try {
      this.rl?.close();
    } catch {
      /* ignore */
    }
    this.child = null;
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let resp: { id?: number; result?: unknown; error?: string };
    try {
      resp = JSON.parse(trimmed);
    } catch {
      return; // ignore non-JSON noise
    }
    if (typeof resp.id !== 'number') return;
    const p = this.pending.get(resp.id);
    if (!p) return;
    this.pending.delete(resp.id);
    clearTimeout(p.timer);
    if (resp.error) p.reject(new Error(resp.error));
    else p.resolve(resp.result);
  }

  /** Send a JSON-RPC request. Rejects on timeout / engine death. Redacts secrets on write methods. */
  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.available() || !this.child) throw new Error('buddy-memory engine unavailable');
    const safe = WRITE_METHODS.has(method) ? this.redactParams(params) : params;
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`buddy-memory ${method} timed out`));
      }, this.callTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child!.stdin.write(`${JSON.stringify({ id, method, params: safe })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private redactParams(params: Record<string, unknown>): Record<string, unknown> {
    const out = redactRememberInput(params);
    for (const key of ['abstract', 'title']) {
      const v = out[key];
      if (typeof v === 'string') out[key] = redactSecrets(v);
    }
    return out;
  }

  /** Stop the engine (test seam / shutdown). */
  close(): void {
    const child = this.child;
    this.fail();
    try {
      if (child && !child.stdin.destroyed) child.stdin.end();
    } catch {
      /* ignore */
    }
    try {
      child?.kill();
    } catch {
      /* ignore */
    }
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
