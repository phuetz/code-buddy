#!/usr/bin/env tsx
// Liste d'import des preuves collectées hors dépôt (lots de la flotte).
//
// Usage :
//   npx tsx scripts/catalog/qualify-proofs.ts --base <dossier> --lot <lot>[:<sous-dossier>]... \
//     [--rewrite <lot>:<préfixe>=<préfixe>]... [--overrides <fichier.json>] [--complements <fichier.json>] \
//     [--emit <racine>] [--catalogue <racine>] [--private-name <nom>]... [--json <sortie.json>] [--md <sortie.md>]
// Chaque lot est un dossier relatif à --base ; ses preuves sont lues dans
// LIVRABLES/preuves (ou le sous-dossier donné) et leurs traces résolues dans le
// lot. Les chemins rendus sont relatifs à --base. Un fichier d'arbitrage
// (contre-vérification) peut requalifier une source : il ne promeut jamais un
// cas en `importable` sans trace relue par la recette. Un fichier de
// compléments ([{ source, lane?, prerequisites?, evidence: [extraits] }]) donne
// la voie ou les prérequis qu'un manifeste ne dit pas, seulement si chaque
// extrait figure dans la trace. --emit écrit, sous la racine donnée (un dépôt ou
// une copie), le manifeste et la trace masquée de chaque importable, sans
// jamais écraser un fichier différent. Une preuve rangée sous un identifiant que
// le catalogue de destination ne montre pas (ni dans l'inventaire, ni découvert
// dans le code) est refusée : ce catalogue est --catalogue, sinon la racine de
// --emit, sinon le dépôt qui contient ce script. Le login et le nom de la machine de
// l'opérateur, plus chaque --private-name, sont masqués en `<nom>` dans ce qui
// part vers le dépôt : le manifeste de chaque importable (`manifest`) et la
// trace émise (mots entiers, toute casse, 3 caractères ou plus). La liste
// --json/--md reste un document de travail du pilote : ses autres champs
// (`observed`, `missing`, raisons, artefact déclaré) gardent le texte du lot.
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  qualifyProofDirectory, writeEmittedProof, type Complement, type EmittedFiles, type QualifiedProof,
} from '../../src/catalog/proof-qualification.js';
import { catalogFeatureIds } from '../../src/catalog/status.js';

interface Override {
  source: string;
  decision: 'refuse' | 'inconnu';
  reason: string;
  replacedBy?: string;
}

interface Row extends QualifiedProof { lot: string; override: string | null; replacedBy: string | null; emitted: EmittedFiles | null }

const args = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const base = value('--base');
const lots = args.flatMap((arg, index) => arg === '--lot' && args[index + 1] ? [args[index + 1]!] : []);
if (!base || lots.length === 0) {
  process.stderr.write('Usage : qualify-proofs.ts --base <dossier> --lot <lot>[:<sous-dossier>]... [--rewrite lot:a=b] [--overrides f] [--complements f] [--emit racine] [--catalogue racine] [--private-name nom]... [--json f] [--md f]\n');
  process.exit(2);
}
// --rewrite <lot>:<préfixe écrit>=<préfixe dans le lot>, essayé après les emplacements par défaut.
const rewrites = new Map<string, Array<[string, string]>>();
for (const [index, arg] of args.entries()) {
  if (arg !== '--rewrite' || !args[index + 1]) continue;
  const match = /^([^:]+):([^=]+)=(.+)$/.exec(args[index + 1]!);
  if (!match) { process.stderr.write(`Réécriture invalide : ${args[index + 1]}\n`); process.exit(2); }
  rewrites.set(match[1]!, [...(rewrites.get(match[1]!) ?? []), [match[2]!, match[3]!]]);
}
const overridesFile = value('--overrides');
const overrides = new Map<string, Override>(overridesFile
  ? (JSON.parse(readFileSync(overridesFile, 'utf8')) as Override[]).map((item) => [item.source, item])
  : []);
const complementsFile = value('--complements');
const complements = new Map<string, Complement>(complementsFile
  ? (JSON.parse(readFileSync(complementsFile, 'utf8')) as Array<Complement & { source: string }>).map((item) => [item.source, item])
  : []);
const emit = value('--emit');
// Catalogue de destination : ses identifiants (inventaire et entrées découvertes) bornent ce qui est importable.
const catalogueRoot = path.resolve(value('--catalogue') ?? emit ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
let featureIds: Set<string>;
try { featureIds = catalogFeatureIds(catalogueRoot); } catch (error) {
  process.stderr.write(`Catalogue illisible sous ${catalogueRoot} : ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
// Login and machine of the operator, then each --private-name: masked in the manifests and traces bound for the repository.
let login = '';
try { login = userInfo().username; } catch { /* no account name on this system */ }
const privateNames = [login, hostname(), hostname().split('.')[0] ?? '',
  ...args.flatMap((arg, index) => arg === '--private-name' && args[index + 1] ? [args[index + 1]!] : [])]
  .filter((name) => name.trim().length >= 3 && name.trim().toLowerCase() !== 'localhost');

const rows: Row[] = [];
const emittable: Array<{ row: Row; lotRoot: string; item: QualifiedProof }> = [];
for (const spec of lots) {
  const [lot, sub = 'LIVRABLES/preuves'] = spec.split(':');
  const lotRoot = path.resolve(base, lot!);
  // Compléments de ce lot, par chemin de la preuve dans le lot.
  const lotComplements = new Map([...complements].filter(([source]) => source.startsWith(`${lot}/`))
    .map(([source, item]) => [source.slice(lot!.length + 1), item]));
  for (const item of qualifyProofDirectory(lotRoot, sub, { rewrites: rewrites.get(lot!) ?? [], lot: lot!, complements: lotComplements, privateNames, featureIds })) {
    const source = `${lot}/${item.source}`;
    const override = overrides.get(source);
    const row: Row = { ...item, lot: lot!, source, artifact: item.artifact ? `${lot}/${item.artifact}` : null,
      override: null, replacedBy: null, emitted: null };
    if (override) {
      row.override = override.reason;
      row.replacedBy = override.replacedBy ?? null;
      if (row.decision === 'importable' || override.decision === 'refuse') {
        row.decision = override.decision;
        row.observedResult = 'inconnu';
        row.manifest = null;
        row.reasons = [...row.reasons, `Arbitrage : ${override.reason}`];
      }
    }
    rows.push(row);
    if (row.decision === 'importable') emittable.push({ row, lotRoot, item });
  }
}
for (const source of overrides.keys()) {
  if (!rows.some((row) => row.source === source)) process.stderr.write(`Arbitrage sans source lue : ${source}\n`);
}
for (const source of complements.keys()) {
  if (!rows.some((row) => row.source === source)) process.stderr.write(`Complément sans source lue : ${source}\n`);
}
if (emit) {
  for (const { row, lotRoot, item } of emittable) row.emitted = writeEmittedProof(lotRoot, item, path.resolve(emit), { privateNames });
}

const count = (decision: string): number => rows.filter((row) => row.decision === decision).length;
const summary = { total: rows.length, importable: count('importable'), refuse: count('refuse'), inconnu: count('inconnu') };
const output = { schemaVersion: 1, base: '<BASE>', lots, summary, rows };
const json = value('--json');
if (json) writeFileSync(json, `${JSON.stringify(output, null, 2)}\n`);
const md = value('--md');
if (md) {
  const cell = (text: string | null): string => (text ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    '# Liste d’import des preuves', '',
    `${summary.total} candidates : ${summary.importable} importables, ${summary.refuse} refusées, ${summary.inconnu} inconnues.`, '',
    '| Source | Fonction | Révision | Résultat déclaré | Résultat observé | Décision | Artefact | SHA-256 | Voie | Prérequis | Raisons |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((row) => `| ${cell(row.source)} | ${cell(row.featureId)} | ${cell(row.revision?.slice(0, 12) ?? null)} | ${cell(row.declaredResult)} | ${row.observedResult} | ${row.decision} | ${cell(row.artifact)} | ${cell(row.artifactSha256?.slice(0, 16) ?? null)} | ${cell(row.lane && row.laneOrigin === 'résumé' ? `${row.lane} (lue dans le résumé)` : row.lane && row.laneOrigin === 'complément' ? `${row.lane} (complément attesté par la trace)` : row.lane)} | ${cell(row.prerequisites && row.prerequisitesOrigin !== 'déclarés' ? `${row.prerequisites} (${row.prerequisitesOrigin})` : row.prerequisites)} | ${cell([...row.reasons, row.replacedBy ? `Remplacée par ${row.replacedBy}` : ''].filter(Boolean).join(' '))} |`),
  ];
  writeFileSync(md, `${lines.join('\n')}\n`);
}
process.stdout.write(`${JSON.stringify(summary)}\n`);
