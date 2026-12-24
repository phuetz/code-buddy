import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readVerdict } from './verdict.js';
import { requireHarness, type ModelIdentity } from './family.js';
export interface HarnessStage extends ModelIdentity {
  name: string; cwd?: string; report?: string; [key: string]: unknown;
}
export interface StageSnapshot {
  name: string; status: string; verdict: string;
}
export interface LotSnapshot {
  lot: string; status: string; stages: StageSnapshot[];
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Objet JSON attendu');
  return value as Record<string, unknown>;
}
export function parseStages(value: unknown): HarnessStage[] {
  const rows = Array.isArray(value) ? value.flat() : object(value).jobs;
  if (!Array.isArray(rows)) throw new Error('FILE.json : liste de voies ou jobs attendue');
  const names = new Set<string>();
  return rows.map(row => {
    const source = object(row);
    const stage: Record<string, unknown> = { ...source, name: source.name ?? source.key };
    if (typeof stage.name !== 'string' || !/^[\w.-]+$/.test(stage.name) || ['.', '..'].includes(stage.name)
      || names.has(stage.name) || typeof stage.agent !== 'string') throw new Error('Étape invalide ou dupliquée');
    if (stage.report !== undefined && typeof stage.report !== 'string') throw new Error('Rapport invalide');
    if (stage.model !== undefined && typeof stage.model !== 'string') throw new Error('Modèle invalide');
    names.add(stage.name);
    return stage as HarnessStage;
  });
}
/** Resolve every existing component; never follow a link outside the selected root. */
export async function contained(root: string, relative: string): Promise<string> {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new Error('Chemin hors registre');
  const base = await fs.realpath(root);
  const target = path.resolve(base, relative);
  if (!target.startsWith(base + path.sep)) throw new Error('Chemin hors registre');
  let cursor = base;
  for (const part of path.relative(base, target).split(path.sep)) {
    cursor = path.join(cursor, part);
    try {
      const resolved = await fs.realpath(cursor);
      if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new Error('Lien hors registre');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return target;
}
export async function optionalJSON(file: string): Promise<unknown | undefined> {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw new Error('JSON invalide (contenu masqué)');
    throw error;
  }
}
export class HarnessRegistry {
  constructor(readonly root = process.env.CODEBUDDY_FLEET_HARNESS_ROOT ?? path.join(os.homedir(), 'Videos', 'Partage')) {}
  async validateRoot(): Promise<void> {
    requireHarness();
    try {
      if (!(await fs.stat(this.root)).isDirectory()) throw new Error('racine non répertoire');
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new Error('racine introuvable');
      }
      throw error;
    }
  }
  /** Read paths may cross lots, but never the configured registry boundary. */
  private async readPath(directory: string, file: string): Promise<string> {
    const root = await fs.realpath(this.root);
    const target = path.resolve(directory, file);
    // A report may spell the registry as it was configured, including a
    // junction or a Windows short name. Check its suffix from the real root.
    const fromConfigured = path.relative(path.resolve(this.root), target);
    if (fromConfigured && !path.isAbsolute(fromConfigured) && fromConfigured.split(path.sep)[0] !== '..') {
      return contained(root, fromConfigured);
    }
    return contained(root, path.relative(root, target));
  }
  async directory(lot: string): Promise<string> {
    requireHarness();
    await this.validateRoot();
    return contained(this.root, lot);
  }
  async stages(lot: string): Promise<HarnessStage[]> {
    const directory = await this.directory(lot);
    return parseStages(await optionalJSON(await this.readPath(directory, 'FILE.json')));
  }
  async show(lot: string): Promise<LotSnapshot> {
    const directory = await this.directory(lot);
    const stages: StageSnapshot[] = [];
    for (const stage of await this.stages(lot)) {
      const state = await optionalJSON(await this.readPath(directory, `${stage.name}/etat.json`));
      let report = '';
      try { report = await fs.readFile(await this.readPath(directory, stage.report ?? `${stage.name}/RAPPORT.md`), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const status = state === undefined ? 'waiting' : object(state).status;
      if (typeof status !== 'string') throw new Error('etat.json : statut invalide');
      stages.push({ name: stage.name, status, verdict: readVerdict(report) });
    }
    const end = await optionalJSON(await this.readPath(directory, 'TERMINE.json'));
    const status = end === undefined ? (stages.some(s => s.status === 'running') ? 'running' : 'waiting') : object(end).status;
    if (typeof status !== 'string') throw new Error('TERMINE.json : statut invalide');
    return { lot, status, stages };
  }
  async list(): Promise<Array<LotSnapshot | { lot: string; error: string }>> {
    requireHarness();
    await this.validateRoot();
    const result: Array<LotSnapshot | { lot: string; error: string }> = [];
    for (const entry of (await fs.readdir(this.root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const directory = await this.directory(entry.name);
      try {
        if (await optionalJSON(await this.readPath(directory, 'FILE.json')) === undefined) continue;
        result.push(await this.show(entry.name));
      } catch (error) { result.push({ lot: entry.name, error: (error as Error).message }); }
    }
    return result;
  }
}
