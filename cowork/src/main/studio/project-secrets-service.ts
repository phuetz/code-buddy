/**
 * Secrets d'un projet App Studio (clés d'API, jetons…), à la manière de
 * l'onglet « Secrets » de bolt.new — mais en local et sans jamais sortir.
 *
 * Règles, toutes appliquées ici (processus principal) :
 * - les valeurs sont rangées HORS du dossier du projet (dossier de données de
 *   Cowork, un fichier 0600 par projet, nommé par le sha256 du chemin réel) :
 *   ni l'agent (qui lit le projet), ni les versions (`.codebuddy/…git`), ni
 *   l'export zip ne peuvent les voir ;
 * - le renderer ne reçoit jamais une valeur : seulement les noms et une
 *   longueur (`list`) ;
 * - elles n'entrent que dans l'environnement des processus du projet (serveur
 *   de dev, build) : Vite expose `VITE_*` lu dans `process.env` ;
 * - tout texte qui part vers le modèle, s'affiche ou se journalise passe par
 *   `redact`, qui masque aussi les valeurs d'un `.env*` déjà présent dans le
 *   projet ;
 * - aucune valeur n'est journalisée (le service n'écrit aucun journal de
 *   valeur ; les erreurs ne citent que le nom).
 *
 * @module main/studio/project-secrets-service
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { assertTrustedRoot, isForbiddenProjectRoot } from './studio-versions-service.js';
import { isPathWithinRoot } from '../utils/path-containment.js';

/**
 * Causes connues d'un refus. `error` est le message technique (libre, non traduit) ; `code` est stable :
 * c'est lui que l'écran traduit, jamais le texte de `error`.
 */
export type SecretsFailureCode =
  | 'invalid-name'
  | 'empty-value'
  | 'value-refused'
  | 'value-too-short'
  | 'too-many'
  | 'failed';

export type SecretsResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: SecretsFailureCode; /** Longueur minimale, pour `value-too-short`. */ min?: number };

export interface SecretEntry {
  key: string;
  /** Longueur de la valeur (jamais la valeur). */
  length: number;
}

/** Remplacement affiché à la place d'une valeur secrète. */
export const REDACTED = '[secret masqué]';

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE = 8 * 1024;
const MAX_KEYS = 100;
/** En dessous, une valeur est trop courte pour être masquée sans casser le texte. */
const MIN_REDACT_LENGTH = 4;
const ENV_SCAN_SKIP = new Set(['node_modules', '.git', '.codebuddy', 'dist', 'build', 'out', '.next', '.vite', '.studio-probe-dist', 'coverage']);
const ENV_SCAN_MAX_DEPTH = 6;
const VALUES_TTL_MS = 2000;
const ENV_SCAN_MAX_FILES = 50;

/** `.env` d'un projet ; liens de fichiers confinés acceptés, jamais de dossier lié. */
async function findEnvFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > ENV_SCAN_MAX_DEPTH || found.length >= ENV_SCAN_MAX_FILES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ENV_SCAN_SKIP.has(entry.name)) await walk(abs, depth + 1);
      } else if (entry.name === '.env' || entry.name.startsWith('.env.')) {
        let file = entry.isFile() ? abs : null;
        if (entry.isSymbolicLink()) {
          const target = await fs.realpath(abs).catch(() => null);
          if (target && isPathWithinRoot(root, target)
            && await fs.stat(target).then((st) => st.isFile(), () => false)) file = target;
        }
        if (!file) continue;
        found.push(file);
        if (found.length >= ENV_SCAN_MAX_FILES) return;
      }
    }
  };
  await walk(root, 0);
  return found;
}

export function isValidSecretKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_RE.test(key);
}

/** Lit un fichier au format dotenv (KEY=valeur, # commentaires, guillemets simples). */
export function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2] ?? '';
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    out[m[1] as string] = value;
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Masque chaque valeur (la plus longue d'abord : une valeur peut en contenir une autre). */
export function redactText(text: string, values: readonly string[]): string {
  if (!text) return text;
  const list = [...new Set(values.filter((v) => typeof v === 'string' && v.length >= MIN_REDACT_LENGTH))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const value of list) {
    if (out.includes(value)) out = out.replace(new RegExp(escapeRegExp(value), 'g'), REDACTED);
  }
  return out;
}

/** Dossiers jamais inclus dans l'export zip, donc inutiles à fouiller avant lui. */
export const ZIP_SCAN_SKIP_DIRS = ['node_modules', '.git', '.codebuddy', 'dist', 'build', 'out', '.studio-probe-dist'];

export interface ProjectSecretsOptions {
  /** Dossier de stockage (hors projet), ex. `<userData>/studio-secrets`. */
  storeDir: string;
  trustedRoots?: () => string[];
}

export class ProjectSecretsService {
  private readonly storeDir: string;
  private readonly trustedRoots: (() => string[]) | undefined;

  constructor(options: ProjectSecretsOptions) {
    this.storeDir = options.storeDir;
    this.trustedRoots = options.trustedRoots;
  }

  private fileFor(realRoot: string): string {
    const id = createHash('sha256').update(realRoot).digest('hex').slice(0, 32);
    return path.join(this.storeDir, `${id}.json`);
  }

  private async readVars(realRoot: string): Promise<Record<string, string>> {
    try {
      const raw = JSON.parse(await fs.readFile(this.fileFor(realRoot), 'utf8')) as { vars?: unknown };
      const vars = raw.vars && typeof raw.vars === 'object' ? (raw.vars as Record<string, unknown>) : {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(vars)) if (isValidSecretKey(k) && typeof v === 'string') out[k] = v;
      return out;
    } catch {
      return {};
    }
  }

  private async writeVars(realRoot: string, vars: Record<string, string>): Promise<void> {
    await fs.mkdir(this.storeDir, { recursive: true, mode: 0o700 });
    const file = this.fileFor(realRoot);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ vars }), { mode: 0o600 });
    await fs.rename(tmp, file);
    if (process.platform !== 'win32') await fs.chmod(file, 0o600).catch(() => undefined);
  }

  private root(root: unknown): Promise<string> {
    return assertTrustedRoot(root, this.trustedRoots);
  }

  /** Noms et longueurs : c'est tout ce que le renderer reçoit. */
  async list(root: unknown): Promise<SecretsResult<SecretEntry[]>> {
    try {
      const vars = await this.readVars(await this.root(root));
      return {
        ok: true,
        data: Object.keys(vars)
          .sort()
          .map((key) => ({ key, length: (vars[key] ?? '').length })),
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'failed' };
    }
  }

  async set(root: unknown, key: unknown, value: unknown): Promise<SecretsResult<SecretEntry[]>> {
    try {
      const real = await this.root(root);
      if (!isValidSecretKey(key)) return { ok: false, error: 'nom de variable invalide (lettres, chiffres, _)', code: 'invalid-name' };
      if (typeof value !== 'string' || value.length === 0) return { ok: false, error: `valeur vide pour ${key}`, code: 'empty-value' };
      if (value.length > MAX_VALUE || /[\r\n\0]/.test(value)) return { ok: false, error: `valeur refusée pour ${key}`, code: 'value-refused' };
      // Plus courte, elle ne pourrait pas être masquée sans abîmer le texte : refusée.
      if (value.length < MIN_REDACT_LENGTH) return { ok: false, error: `valeur trop courte pour ${key} (${MIN_REDACT_LENGTH} caractères au moins)`, code: 'value-too-short', min: MIN_REDACT_LENGTH };
      const vars = await this.readVars(real);
      if (!(key in vars) && Object.keys(vars).length >= MAX_KEYS) return { ok: false, error: 'trop de secrets', code: 'too-many' };
      vars[key] = value;
      await this.writeVars(real, vars);
      this.valuesCache.clear();
      return this.list(real);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'failed' };
    }
  }

  async remove(root: unknown, key: unknown): Promise<SecretsResult<SecretEntry[]>> {
    try {
      const real = await this.root(root);
      if (!isValidSecretKey(key)) return { ok: false, error: 'nom de variable invalide', code: 'invalid-name' };
      const vars = await this.readVars(real);
      delete vars[key];
      await this.writeVars(real, vars);
      this.valuesCache.clear();
      return this.list(real);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'failed' };
    }
  }

  /** Variables à injecter dans les processus du projet (processus principal seulement). */
  async envFor(root: string): Promise<Record<string, string>> {
    try {
      return await this.readVars(await fs.realpath(root));
    } catch {
      return {};
    }
  }

  /** Toutes les valeurs à masquer : secrets rangés + valeurs des `.env*` du projet. */
  private readonly valuesCache = new Map<string, { at: number; values: string[] }>();

  /**
   * Valeurs à masquer, gardées 2 s par projet : le relais console et les
   * journaux masquent chaque message, et relire l'arbre du projet à chaque
   * fois coûterait cher sous un flux rapide. Un `set`/`remove` vide le cache.
   */
  async valuesFor(root: string): Promise<string[]> {
    const hit = this.valuesCache.get(root);
    if (hit && Date.now() - hit.at < VALUES_TTL_MS) return hit.values;
    const values = await this.computeValues(root);
    this.valuesCache.set(root, { at: Date.now(), values });
    return values;
  }

  private async computeValues(root: string): Promise<string[]> {
    let real: string;
    try {
      real = await fs.realpath(root);
    } catch {
      return [];
    }
    const values = Object.values(await this.readVars(real));
    // No approval policy means vault-only redaction, never discovery in an
    // arbitrary cwd. Even an overly broad policy cannot authorize system roots.
    if (!this.trustedRoots || isForbiddenProjectRoot(real)) return values;
    // Les .env* ne sont lus que dans un espace de confiance (la racine vient du renderer).
    const trusted = await assertTrustedRoot(real, this.trustedRoots).then(() => true, () => false);
    if (!trusted) return values;
    // Tous les `.env` / `.env.*` du projet, sous-dossiers compris (monorepo :
    // `apps/web/.env`, `server/.env.local`…), hors dépendances et sorties.
    for (const file of await findEnvFiles(real)) {
      const text = await fs.readFile(file, 'utf8').catch(() => null);
      if (text) values.push(...Object.values(parseDotenv(text)));
    }
    return values;
  }

  async redact(root: unknown, text: unknown): Promise<SecretsResult<string>> {
    if (typeof text !== 'string') return { ok: false, error: 'texte invalide' };
    // Dossier pas encore créé (1re génération dans un nouveau dossier) : aucun
    // secret ne peut lui appartenir, le texte part tel quel.
    if (typeof root === 'string' && path.isAbsolute(root)) {
      const exists = await fs.stat(root).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT');
      if (!exists) return { ok: true, data: text };
    }
    try {
      const real = await this.root(root);
      return { ok: true, data: redactText(text, await this.valuesFor(real)) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), code: 'failed' };
    }
  }

  /**
   * Fichiers qui partiraient dans l'export zip et contiennent une valeur
   * secrète en clair (les `.env*`, exclus du zip, ne comptent pas).
   */
  async findZipLeaks(root: string): Promise<string[]> {
    const leaks = await this.findLeaks(root, root, { skipDirs: ZIP_SCAN_SKIP_DIRS });
    // Le zip réinclut les médias générés sous .codebuddy/media-generation : fouillés aussi.
    const media = path.join(root, '.codebuddy', 'media-generation');
    const mediaLeaks = await this.findLeaks(root, media).catch(() => [] as string[]);
    leaks.push(...mediaLeaks.map((rel) => path.join('.codebuddy', 'media-generation', rel)));
    return leaks.filter((rel) => !/(^|[\\/])\.env(\.|$)/.test(rel));
  }

  /**
   * Cherche une valeur secrète dans les fichiers d'un dossier exporté (site
   * construit). Renvoie les chemins relatifs fautifs — jamais la valeur.
   */
  async findLeaks(root: string, dir: string, options: { skipDirs?: readonly string[] } = {}): Promise<string[]> {
    const skip = new Set(options.skipDirs ?? []);
    const values = (await this.valuesFor(root)).filter((v) => v.length >= MIN_REDACT_LENGTH);
    if (values.length === 0) return [];
    const leaks: string[] = [];
    const walk = async (current: string): Promise<void> => {
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const abs = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!skip.has(entry.name)) await walk(abs);
        }
        else if (entry.isFile() || entry.isSymbolicLink()) {
          // Un lien symbolique vers un fichier est lu à travers (un lien vers un
          // dossier n'est pas parcouru : pas de boucle).
          if (entry.isSymbolicLink()) {
            const target = await fs.stat(abs).catch(() => null);
            if (!target?.isFile()) continue;
          }
          const buf = await fs.readFile(abs).catch(() => null);
          if (!buf || buf.length > 20 * 1024 * 1024) continue;
          const text = buf.toString('latin1');
          const utf = buf.toString('utf8');
          if (values.some((v) => utf.includes(v) || text.includes(v))) leaks.push(path.relative(dir, abs));
        }
      }
    };
    await walk(dir);
    return leaks.sort();
  }
}

/**
 * Export du site : un secret du projet ne doit JAMAIS sortir dans le site
 * exporté (une variable VITE_ est intégrée au bundle). Dossier exporté
 * supprimé et export refusé si une valeur s'y retrouve.
 */
export async function guardSiteExport<T extends { ok: boolean }>(
  service: Pick<ProjectSecretsService, 'findLeaks'>,
  root: unknown,
  outcome: T,
): Promise<T | { ok: false; error: string; code: 'secretLeak'; files: string[] }> {
  const savedTo = (outcome as { data?: { savedTo?: unknown } }).data?.savedTo;
  if (!outcome.ok || typeof root !== 'string' || typeof savedTo !== 'string') return outcome;
  const leaks = await service.findLeaks(root, savedTo).catch(() => [] as string[]);
  if (leaks.length === 0) return outcome;
  await fs.rm(savedTo, { recursive: true, force: true }).catch(() => undefined);
  return {
    ok: false,
    error:
      `Export annulé : un secret du projet se retrouve dans le site construit (${leaks.slice(0, 3).join(', ')}). ` +
      "Une variable VITE_ est publique une fois construite : ne l'y mettez pas.",
    // Cas stable pour l'interface : la phrase est écrite au rendu, dans la langue active.
    code: 'secretLeak',
    files: leaks.slice(0, 3),
  };
}

export const PROJECT_SECRETS_CHANNELS = {
  list: 'studio.secrets.list',
  set: 'studio.secrets.set',
  remove: 'studio.secrets.remove',
  redact: 'studio.secrets.redact',
} as const;

export function registerProjectSecretsIpc(
  ipcMain: { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void },
  service: ProjectSecretsService,
): void {
  ipcMain.handle(PROJECT_SECRETS_CHANNELS.list, (_e, root) => service.list(root));
  ipcMain.handle(PROJECT_SECRETS_CHANNELS.set, (_e, root, key, value) => service.set(root, key, value));
  ipcMain.handle(PROJECT_SECRETS_CHANNELS.remove, (_e, root, key) => service.remove(root, key));
  ipcMain.handle(PROJECT_SECRETS_CHANNELS.redact, (_e, root, text) => service.redact(root, text));
}
