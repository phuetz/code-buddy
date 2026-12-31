import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  qualifyProofCandidate, qualifyProofDirectory, writeEmittedProof, type QualifyOptions,
} from '../../src/catalog/proof-qualification.js';
import { notAttemptedReason } from '../../src/catalog/proof-rules.js';
import { buildCatalog, catalogFeatureIds, renderCatalogMarkdown, UNVERIFIED_PROOF_REASON } from '../../src/catalog/status.js';

const REVISION = 'c'.repeat(40);
const roots: string[] = [];

function put(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function sha(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function lot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'catalog-qualification-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A tool's structured result. */
function labeled(text: string): string {
  return `${JSON.stringify({ result: { content: text } })}\n`;
}

/** The report the canonical recipe (`scripts/catalog/recette-isolee.mjs`) writes next to the stdout it records. */
function recipeFor(stdout: string, exitCode = 0): string {
  return `${JSON.stringify({
    started: '2026-12-06T20:00:00.000Z', command: ['node', 'dist/cli-boot.js', 'tool', 'run', 'read_file', 'plages.txt'], dir: '/tmp/parcours',
    service: 'none', sandbox: null, env: {}, exitCode, signal: null, error: null, stdoutSha256: sha(stdout),
    stdoutBytes: Buffer.byteLength(stdout), expected: [], missing: [], stderrTail: '',
  }, null, 2)}\n`;
}

/** A text stdout recorded by the canonical recipe: the stdout and, next to it, the report that vouches for its bytes. */
function putRecorded(root: string, relative: string, stdout: string, exitCode = 0): void {
  put(root, relative, stdout);
  put(root, `${relative}.recette.json`, recipeFor(stdout, exitCode));
}

const POSITIVE_TRACE = labeled('$ buddy tool run read_file plages.txt\nLIGNE-HAUTE\nETIQUETTE-012\nexit=0\n');

function base(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1, featureId: 'tool:read_file', kind: 'field', result: 'passed',
    date: '2026-12-06T20:00:00Z', revision: REVISION, artifact: 'LIVRABLES/traces/read.txt',
    pathUsed: 'cli-headless', prerequisites: 'Linux x64, Node 24, HOME isolé', summary: 'Lecture réelle : « ETIQUETTE-012 » affiché.', ...overrides,
  };
}

describe('proof import recipe', () => {
  it('imports a positive witness only with a full SHA, a re-read effect and a resolved trace path', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({}));
    expect(result.decision).toBe('importable');
    expect(result.observedResult).toBe('passed');
    expect(result.revision).toBe(REVISION);
    expect(result.artifact).toBe('LIVRABLES/traces/read.txt');
    expect(result.artifactSha256).toBe(sha(POSITIVE_TRACE));
    expect(result.observed).toEqual(['ETIQUETTE-012']);
    expect(result.missing).toEqual([]);
    expect(result.lane).toBe('cli-headless');
  });

  it('refuses a summary that promises an effect the artifact does not show', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', '$ buddy tool run read_file plages.txt\nexit=0\n');
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({}));
    expect(result.decision).toBe('refuse');
    expect(result.missing).toEqual(['ETIQUETTE-012']);
    expect(result.reasons.join(' ')).toMatch(/effet promis absent/);
  });

  it('refuses a passing summary with no observable effect to re-read', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'p.json', base({ summary: 'Tout fonctionne.' }));
    expect(result.decision).toBe('refuse');
    expect(result.reasons.join(' ')).toMatch(/aucun effet observable/);
  });

  it('refuses a case that was not attempted but filed as failed, and keeps it unknown', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/discord.txt', 'NON TESTÉE : jeton tiers requis, aucune exécution.\n');
    const result = qualifyProofCandidate(root, 'p.json', base({
      featureId: 'tool:discord_admin', result: 'failed', artifact: 'LIVRABLES/traces/discord.txt',
      summary: 'NON TESTÉE : « DISCORD_BOT_TOKEN » absent.',
    }));
    expect(result.decision).toBe('refuse');
    expect(result.observedResult).toBe('inconnu');
    expect(result.reasons.join(' ')).toMatch(/non tenté/);
  });

  it('refuses an artifact that cannot be found, is empty or escapes the lot', () => {
    const root = lot();
    const outside = lot();
    put(outside, 'trace.txt', POSITIVE_TRACE);
    put(root, 'LIVRABLES/traces/empty.txt', '');
    symlinkSync(path.join(outside, 'trace.txt'), path.join(root, 'LIVRABLES/traces/link.txt'));
    for (const artifact of ['LIVRABLES/traces/absent.txt', 'LIVRABLES/traces/empty.txt', '../outside/trace.txt',
      path.join(outside, 'trace.txt'), 'LIVRABLES/traces/link.txt']) {
      const result = qualifyProofCandidate(root, 'p.json', base({ artifact }));
      expect(result.decision, artifact).toBe('refuse');
      expect(result.reasons.join(' '), artifact).toMatch(/artefact introuvable/);
      expect(result.artifactSha256, artifact).toBeNull();
    }
  });

  it('refuses an abbreviated or missing revision', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    expect(qualifyProofCandidate(root, 'p.json', base({ revision: 'cccccccc' })).decision).toBe('refuse');
    expect(qualifyProofCandidate(root, 'p.json', base({ revision: undefined })).decision).toBe('refuse');
  });

  it('keeps a path without execution as an unknown witness, never as failed', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/morph.txt', 'Outil désactivé sans clé : aucun appel.\n');
    const result = qualifyProofCandidate(root, 'p.json', base({
      featureId: 'tool:edit_file', result: 'not_tested', pathUsed: 'none',
      artifact: 'LIVRABLES/traces/morph.txt', summary: 'NON TESTÉE : clé payante requise.',
    }));
    expect(result.decision).toBe('inconnu');
    expect(result.observedResult).toBe('inconnu');
    expect(result.declaredResult).toBe('not_tested');
  });

  it('ignores code references and variable names when extracting promised effects', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'p.json', base({
      summary: 'Lecture « ETIQUETTE-012 » (`src/tools/read.ts:12`, `MORPH_API_KEY` sans effet).',
    }));
    expect(result.observed).toEqual(['ETIQUETTE-012']);
    expect(result.decision).toBe('importable');
  });

  it('re-reads effects in a JSON-escaped or ANSI trace and checks each part of an elided excerpt in order', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/pty.json', JSON.stringify({ out: '\u001b[32mScript completed in 170ms\u001b[0m\n\nCODE_EXEC_OK_42\n' }));
    const shown = qualifyProofCandidate(root, 'p.json', base({ artifact: 'LIVRABLES/traces/pty.json',
      summary: 'PTY : « Script completed in 170ms CODE_EXEC_OK_42 », puis « Script … OK_42 » via `handleRun` et `Executor.run`.' }));
    expect(shown.observed).toEqual(['Script completed in 170ms CODE_EXEC_OK_42', 'Script … OK_42']);
    expect(shown.decision).toBe('importable');
    const reversed = qualifyProofCandidate(root, 'p.json', base({ artifact: 'LIVRABLES/traces/pty.json',
      summary: 'Ordre inversé : « OK_42 … Script ».' }));
    expect(reversed.decision).toBe('refuse');
  });

  it('reads the explicit observed excerpts when the summary quotes none', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const ok = qualifyProofCandidate(root, 'p.json', base({ summary: 'Lecture réelle.', observed: ['LIGNE-HAUTE', 'exit=0'] }));
    expect(ok.decision).toBe('importable');
    const ko = qualifyProofCandidate(root, 'p.json', base({ summary: 'Lecture réelle.', observed: ['LIGNE-BASSE'] }));
    expect(ko.decision).toBe('refuse');
    expect(ko.missing).toEqual(['LIGNE-BASSE']);
  });

  it('refuses a candidate whose declared digest differs from the trace it re-reads', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const ok = qualifyProofCandidate(root, 'p.json', base({ artifactSha256: sha(POSITIVE_TRACE).toUpperCase() }));
    expect(ok.decision).toBe('importable');
    const ko = qualifyProofCandidate(root, 'p.json', base({ artifactSha256: sha('autre trace') }));
    expect(ko.decision).toBe('refuse');
    expect(ko.reasons).toEqual(['empreinte déclarée différente de l’artefact relu.']);
  });

  it('resolves a trace staged under the proof folder or through an explicit rewrite, and says which path it read', () => {
    const root = lot();
    put(root, 'LIVRABLES/preuves/traces/read.md', POSITIVE_TRACE);
    put(root, 'LIVRABLES/traces/other.md', POSITIVE_TRACE);
    const staged = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ artifact: 'docs/preuves/traces/read.md' }));
    expect(staged.decision).toBe('importable');
    expect(staged.declaredArtifact).toBe('docs/preuves/traces/read.md');
    expect(staged.artifact).toBe('LIVRABLES/preuves/traces/read.md');
    const unmapped = qualifyProofCandidate(root, 'LIVRABLES/preuves/o.json', base({ artifact: 'docs/preuves/traces-x/other.md' }));
    expect(unmapped.decision).toBe('refuse');
    const mapped = qualifyProofCandidate(root, 'LIVRABLES/preuves/o.json', base({ artifact: 'docs/preuves/traces-x/other.md' }),
      { rewrites: [['docs/preuves/traces-x/', 'LIVRABLES/traces/']] });
    expect(mapped.artifact).toBe('LIVRABLES/traces/other.md');
    expect(mapped.decision).toBe('importable');
  });

  it('qualifies every JSON of a lot directory and reports invalid JSON', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    put(root, 'LIVRABLES/preuves/a.json', JSON.stringify(base({})));
    put(root, 'LIVRABLES/preuves/b.json', '{ tronqué');
    const results = qualifyProofDirectory(root, 'LIVRABLES/preuves');
    expect(results.map((item) => [item.source, item.decision])).toEqual([
      ['LIVRABLES/preuves/a.json', 'importable'],
      ['LIVRABLES/preuves/b.json', 'refuse'],
    ]);
  });
});

describe('catalog status with re-read effects', () => {
  function catalogRoot(): string {
    const root = lot();
    put(root, 'src/feature.ts', 'export const feature = true;');
    put(root, 'src/index.ts', "program.command('feature');");
    put(root, 'docs/catalog/inventory.json', JSON.stringify({ schemaVersion: 1, features: [{
      id: 'feature', title: 'Feature', codePaths: ['src/feature.ts'],
      entrypoint: { kind: 'cli', checks: [{ file: 'src/index.ts', contains: "program.command('feature')" }] },
    }] }));
    put(root, 'docs/preuves/traces/feature.txt', POSITIVE_TRACE);
    return root;
  }

  function record(root: string, extra: Record<string, unknown>): void {
    put(root, 'docs/preuves/feature.json', JSON.stringify({
      schemaVersion: 1, featureId: 'feature', kind: 'field', result: 'passed', date: '2026-12-06T20:00:00Z',
      revision: REVISION, artifact: 'docs/preuves/traces/feature.txt', summary: 'Lecture réelle.', ...extra,
    }));
  }

  it('accepts a proof whose declared excerpts and digest match the trace', () => {
    const root = catalogRoot();
    record(root, { observed: ['ETIQUETTE-012'], artifactSha256: sha(POSITIVE_TRACE) });
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.warnings).toEqual([]);
    expect(catalog.features[0]!.states.testedInSituation).toBe('vrai');
  });

  it('ignores a proof whose declared effect is absent from the trace', () => {
    const root = catalogRoot();
    record(root, { observed: ['ETIQUETTE-999'] });
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toHaveLength(1);
  });

  it('ignores a proof whose trace no longer matches its recorded digest', () => {
    const root = catalogRoot();
    record(root, { artifactSha256: sha('autre contenu') });
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toHaveLength(1);
  });

  it('leaves unknown a proof without trace digest, and asks for its requalification', () => {
    const root = catalogRoot();
    record(root, {});
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve non vérifiée (docs/preuves/feature.json) : sans empreinte d’artefact, à requalifier par l’importeur.']);
  });

  // Each importable candidate is replayed through the final reader with the excerpts and digest the list gives it.
  const READABLE_TRACES: Array<[string, string, string[]]> = [
    ['an MCP result whose text spans lines encoded as \\n in JSON', `${JSON.stringify({
      workspace_read_ok: {
        input: { case: 'workspace_read_ok', name: 'workspace_read', arguments: { repo: 'repo-alpha', path: 'note.txt' } },
        response: { result: { content: [{ type: 'text', text: '1: JETON-314\n2: Deuxieme ligne.\n3: ' }] } },
      },
    }, null, 2)}\n`, ['1: JETON-314 2: Deuxieme ligne.']],
    ['an elided excerpt', labeled('debut ETAPE-A puis du bruit\net enfin ETAPE-B\nexit=0\n'), ['ETAPE-A … ETAPE-B']],
    ['a coloured output in a JSON field', labeled('\u001b[32mCOULEUR-OK\u001b[0m\n'), ['COULEUR-OK']],
    ['a structured result serialized inside a JSON response', `${JSON.stringify({ response: JSON.stringify({ out: 'ligne 1\nREPONSE-IMBRIQUEE\n' }) })}\n`, ['REPONSE-IMBRIQUEE']],
  ];

  it.each(READABLE_TRACES)('reads %s the same way in the import recipe and in the catalogue', (_label, trace, observed) => {
    const lotRoot = lot();
    put(lotRoot, 'LIVRABLES/traces/t.txt', trace);
    // Neutral summary: the default one quotes « ETIQUETTE-012 », which these traces do not show.
    const qualified = qualifyProofCandidate(lotRoot, 'LIVRABLES/preuves/t.json', base({ artifact: 'LIVRABLES/traces/t.txt', observed, summary: 'Lecture réelle.' }));
    expect(qualified.reasons).toEqual([]);
    expect(qualified.decision).toBe('importable');
    const root = catalogRoot();
    put(root, 'docs/preuves/traces/feature.txt', trace);
    record(root, { observed: qualified.observed, artifactSha256: qualified.artifactSha256 });
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.warnings).toEqual([]);
    expect(catalog.features[0]!.states.testedInSituation).toBe('vrai');
  });

  it('refuses in both readers an effect found only in the echoed input', () => {
    const trace = '$ buddy -p "Réponds TEMOIN-SORTIE-CATALOGUE"\nErreur du fournisseur\nexit=1\n';
    const lotRoot = lot();
    put(lotRoot, 'LIVRABLES/traces/t.txt', trace);
    const qualified = qualifyProofCandidate(lotRoot, 'LIVRABLES/preuves/t.json', base({
      artifact: 'LIVRABLES/traces/t.txt', summary: 'Le programme a répondu « TEMOIN-SORTIE-CATALOGUE ».',
    }));
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain('effet promis présent seulement dans l’entrée de la trace : « TEMOIN-SORTIE-CATALOGUE ».');
    const root = catalogRoot();
    put(root, 'docs/preuves/traces/feature.txt', trace);
    record(root, { observed: ['TEMOIN-SORTIE-CATALOGUE'] });
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('inconnu');
  });

  it('does not count a JSON request field as the effect', () => {
    const trace = `${JSON.stringify({ input: { name: 'tool', arguments: { query: 'JETON-DEMANDE' } }, response: { result: { content: [] } } }, null, 2)}\n`;
    const root = lot();
    put(root, 'LIVRABLES/traces/t.txt', trace);
    const qualified = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({ artifact: 'LIVRABLES/traces/t.txt', observed: ['JETON-DEMANDE'], summary: 'Lecture réelle.' }));
    expect(qualified.decision).toBe('refuse');
    expect(qualified.missing).toEqual(['JETON-DEMANDE']);
  });
});

describe('not attempted cases written in French or English', () => {
  it.each(['NON TESTÉ', 'NON TESTÉE', 'non tenté', 'non tentée', 'NOT TESTED', 'non testé', 'NON EXÉCUTÉ'])(
    'keeps « %s : prérequis absent » filed as failed unknown, never importable',
    (lead) => {
      const root = lot();
      put(root, 'LIVRABLES/traces/t.txt', `## Cas\nPrérequis manquant : clé absente\n`);
      const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({
        artifact: 'LIVRABLES/traces/t.txt', result: 'failed', summary: `${lead} : prérequis absent, « Prérequis manquant » relevé.`,
      }));
      expect(result.decision).toBe('refuse');
      expect(result.observedResult).toBe('inconnu');
      expect(result.reasons[0]).toMatch(/^Cas non tenté rangé failed/);
    },
  );

  it.each(['Échec : cas NON TESTÉ faute de clé.', 'Échec : parcours non tentée, Ollama absent.', 'Failure: case NOT TESTED, key missing.'])(
    'keeps « %s » unknown when the word is inside a failed summary',
    (summary) => {
      const root = lot();
      put(root, 'LIVRABLES/traces/t.txt', 'exit=1\n');
      const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({ artifact: 'LIVRABLES/traces/t.txt', result: 'failed', summary }));
      expect(result.decision).toBe('refuse');
      expect(result.observedResult).toBe('inconnu');
    },
  );

  it('keeps a failed summary opening on « NON PROUVE » unknown', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/t.txt', 'panneau affiché\nfetch failed\n');
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({
      artifact: 'LIVRABLES/traces/t.txt', result: 'failed',
      summary: 'NON PROUVE (pas un echec du produit constate) : le panneau répond « fetch failed » mais Appliquer n’a pas été cliqué.',
    }));
    expect(result.decision).toBe('refuse');
    expect(result.observedResult).toBe('inconnu');
  });

  it('does not take « non exécuté » qualifying something else for a non-attempt', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/t.txt', labeled('TypeError: .trim is not a function\nexit=1\n'));
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({
      artifact: 'LIVRABLES/traces/t.txt', result: 'failed',
      summary: 'Faux binaire fidèle au format lu dans le paquet installé (non exécuté) : plantage « .trim is not a function ».',
    }));
    expect(result.decision).toBe('importable');
    expect(result.observedResult).toBe('failed');
  });

  it('does not read a longer word that merely starts like the marker as a non-attempt', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/t.txt', labeled('compteur\nexit=1\n'));
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/t.json', base({
      artifact: 'LIVRABLES/traces/t.txt', result: 'failed', summary: 'Échec réel : « exit=1 » (critère non testéable écarté).',
    }));
    expect(result.decision).toBe('importable');
  });
});

/** Repository root with one curated feature `feature`, no proof yet. */
function emptyCatalogRoot(): string {
  const root = lot();
  put(root, 'src/feature.ts', 'export const feature = true;');
  put(root, 'src/index.ts', "program.command('feature');");
  put(root, 'docs/catalog/inventory.json', JSON.stringify({ schemaVersion: 1, features: [{
    id: 'feature', title: 'Feature', codePaths: ['src/feature.ts'],
    entrypoint: { kind: 'cli', checks: [{ file: 'src/index.ts', contains: "program.command('feature')" }] },
  }] }));
  return root;
}

/**
 * Qualify one candidate of a fresh lot, then replay what the recipe emits through the catalogue.
 * With `recipeExit`, the trace is a stdout recorded by the canonical recipe, its report next to it.
 */
function importThenCatalog(trace: string, overrides: Record<string, unknown>, options: QualifyOptions = {}, recipeExit?: number) {
  const lotRoot = lot();
  if (recipeExit === undefined) put(lotRoot, 'LIVRABLES/traces/t.txt', trace);
  else putRecorded(lotRoot, 'LIVRABLES/traces/t.txt', trace, recipeExit);
  const qualified = qualifyProofCandidate(lotRoot, 'LIVRABLES/preuves/t.json', base({ featureId: 'feature', artifact: 'LIVRABLES/traces/t.txt', ...overrides }), options);
  const root = emptyCatalogRoot();
  const written = qualified.decision === 'importable' ? writeEmittedProof(lotRoot, qualified, root, options) : null;
  const catalog = buildCatalog({ root, revision: REVISION });
  return { qualified, written, root, catalog, state: catalog.features[0]!.states.testedInSituation };
}

describe('catalogue schema applied by the import recipe', () => {
  it.each([
    ['a date without time', { date: '2026-12-06' }, /date ISO avec heure/],
    ['no kind', { kind: undefined }, /kind integration ou field/],
    ['an unknown kind', { kind: 'manual' }, /kind integration ou field/],
    ['no schemaVersion', { schemaVersion: undefined }, /schemaVersion 1/],
    ['a malformed sourceDigest', { sourceDigest: 'abc' }, /sourceDigest SHA-256/],
  ])('refuses a candidate with %s, which the catalogue would ignore', (_label, overrides, reason) => {
    const { qualified } = importThenCatalog(POSITIVE_TRACE, overrides);
    expect(qualified.decision).toBe('refuse');
    expect(qualified.manifest).toBeNull();
    expect(qualified.reasons.join(' ')).toMatch(/^Schéma du catalogue : /u);
    expect(qualified.reasons.join(' ')).toMatch(reason);
    // The catalogue ignores the same manifest copied as is.
    const root = emptyCatalogRoot();
    put(root, 'docs/preuves/traces/t.txt', POSITIVE_TRACE);
    put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature', artifact: 'docs/preuves/traces/t.txt', ...overrides })));
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toHaveLength(1);
  });

  it('emits for each importable candidate a manifest the catalogue accepts without warning', () => {
    const { qualified, written, catalog, state } = importThenCatalog(POSITIVE_TRACE, {});
    expect(qualified.decision).toBe('importable');
    expect(written).not.toBeNull();
    expect(qualified.manifest).toMatchObject({
      schemaVersion: 1, featureId: 'feature', kind: 'field', result: 'passed', revision: REVISION,
      artifact: written!.trace, observed: ['ETIQUETTE-012'], artifactSha256: sha(POSITIVE_TRACE),
      importedFrom: { proof: 'LIVRABLES/preuves/t.json', artifact: 'LIVRABLES/traces/t.txt', artifactSha256: sha(POSITIVE_TRACE) },
    });
    expect(written!.trace).toMatch(/^docs\/preuves\/traces\/feature-[0-9a-f]{8}\.txt$/u);
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });

  it('emits a failed but attempted candidate as a failure the catalogue shows', () => {
    const { qualified, catalog, state } = importThenCatalog(labeled('TypeError: .trim is not a function\nexit=1\n'), {
      result: 'failed', summary: 'Faux binaire fidèle au format lu dans le paquet installé (non exécuté) : plantage « .trim is not a function ».',
    });
    expect(qualified).toMatchObject({ decision: 'importable', observedResult: 'failed' });
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('faux');
  });

  it('masks personal paths in the emitted trace, summary and excerpts, and keeps the original digest aside', () => {
    const trace = '$ buddy tool run read_file /home/alice/qa/plages.txt\nÉcrit dans /data/alice/qa/out.txt\nETIQUETTE-012\n';
    const { qualified, written, root, catalog, state } = importThenCatalog(trace, {
      summary: 'Lecture de /home/alice/qa/plages.txt : « ETIQUETTE-012 ».', observed: ['ETIQUETTE-012', 'Écrit dans /data/alice/qa/out.txt'],
    }, {}, 0);
    expect(qualified.decision).toBe('importable');
    // The stdout the recipe vouches for is emitted wrapped in its report, as JSON.
    expect(written!.trace).toMatch(/^docs\/preuves\/traces\/feature-[0-9a-f]{8}\.json$/u);
    const emitted = readFileSync(path.join(root, written!.trace), 'utf8');
    expect(emitted).not.toMatch(/alice/u);
    expect(emitted).toContain('Écrit dans <chemin>');
    expect(JSON.stringify(qualified.manifest)).not.toMatch(/alice/u);
    expect(qualified.manifest).toMatchObject({
      observed: ['ETIQUETTE-012', 'Écrit dans <chemin>'], artifactSha256: sha(emitted),
      importedFrom: { artifactSha256: sha(trace), recette: 'LIVRABLES/traces/t.txt.recette.json' },
    });
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });

  it('refuses an effect that only a personal path carried', () => {
    const { qualified } = importThenCatalog(labeled('Résultat écrit sous /home/alice/qa\n'), { observed: ['alice'], summary: 'Lecture réelle.' });
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons.join(' ')).toMatch(/effet perdu au masquage des données personnelles/u);
  });

  it('masks the owner and the group of a long listing, in a stdout the recipe vouches for or inside a JSON string', () => {
    const text = '$ ls -la qa/.codebuddy\ndrwxrwxr-x 1 alice alice   0 Dec  6 08:20 .\n-rw-------. 1 alice staff 381 Dec  6 08:48 PLAN.md\nETIQUETTE-012\n';
    const json = `${JSON.stringify({ output: 'total 4\n-rw-r--r--+ 1 alice alice 221184 Dec  6 02:41 codebuddy.db\nETIQUETTE-012' })}\n`;
    for (const [trace, recipeExit] of [[text, 0], [json, undefined]] as const) {
      const { qualified, written, root, state } = importThenCatalog(trace, {}, {}, recipeExit);
      expect(qualified.decision, trace).toBe('importable');
      const emitted = readFileSync(path.join(root, written!.trace), 'utf8');
      expect(emitted, trace).not.toMatch(/alice|staff/u);
      expect(emitted, trace).toMatch(/ 1 <utilisateur> <groupe> +(?:0|381|221184) Dec/u);
      expect(state, trace).toBe('vrai');
    }
  });

  it('masks the names of the operator and of the machine given to the recipe, as whole words', () => {
    const trace = '[fleet:a [Bobhost]] fleet:peer:heartbeat\nconnecté : BOB@bobhost.local\nbobsleigh reste lisible\nETIQUETTE-012\n';
    const { qualified, written, root, catalog, state } = importThenCatalog(trace, {
      summary: 'Pair vu sur bobhost : « ETIQUETTE-012 ».', prerequisites: 'Linux x64 sur Bobhost',
    }, { privateNames: ['bob', 'Bobhost'] }, 0);
    expect(qualified.decision).toBe('importable');
    const emitted = readFileSync(path.join(root, written!.trace), 'utf8');
    expect(emitted).not.toMatch(/\bbob\b|bobhost/iu);
    expect(emitted).toContain('[fleet:a [<nom>]]');
    expect(emitted).toContain('connecté : <nom>@<nom>.local');
    expect(emitted).toContain('bobsleigh reste lisible');
    expect(qualified.manifest).toMatchObject({ summary: 'Pair vu sur <nom> : « ETIQUETTE-012 ».', prerequisites: 'Linux x64 sur <nom>' });
    expect(JSON.stringify(catalog)).not.toMatch(/bobhost/iu);
    expect(state).toBe('vrai');
  });

  it('masks a private name or path that opens a line of a JSON string, and keeps the next line', () => {
    // Before the fix, `\nbobhost` kept the name (the escape glued `n` to it) and the path swallowed `\nETIQUETTE-012`.
    const trace = `${JSON.stringify({
      capture: 'pipe', exitCode: 0,
      stdout: 'ligne 1\nbobhost a rejoint\nbob@bobhost:~$ ls\nÉcrit dans /home/alice/qa/out.txt\nETIQUETTE-012\n',
      pty: 'ok\r\nbob@bobhost:~$ exit\r\n', out: 'col\tbobhost\tfin',
    })}\n`;
    const { qualified, written, root, catalog, state } = importThenCatalog(trace, {}, { privateNames: ['bob', 'bobhost'] });
    expect(qualified.decision).toBe('importable');
    const emitted = readFileSync(path.join(root, written!.trace), 'utf8');
    expect(emitted).not.toMatch(/bob|alice/iu);
    expect(emitted).toContain('\\n<nom> a rejoint\\n<nom>@<nom>:~$ ls\\n');
    expect(emitted).toContain('Écrit dans <chemin>\\nETIQUETTE-012');
    expect(emitted).toContain('ok\\r\\n<nom>@<nom>:~$ exit');
    expect(emitted).toContain('col\\t<nom>\\tfin');
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });

  it('keeps the JSON of a trace whole when a masked path ends before an escaped quote, at any level, and reads it the same', () => {
    // Before the fix, the path swallowed the backslash of `\"`: the masked trace was no longer JSON and its outputs were lost.
    const conversation = [
      JSON.stringify({ role: 'tool', content: 'Exported conversation to /home/alice/qa/cv-export.md' }),
      JSON.stringify({ role: 'assistant', content: JSON.stringify({ status: 'completed', file: '/data/alice/qa/out.txt', etiquette: 'ETIQUETTE-012' }) }),
    ].join('\n');
    const trace = `${JSON.stringify({ messages: conversation, windows: 'C:\\Users\\alice\\qa\\out.txt' }, null, 2)}\n`;
    const { qualified, written, root, catalog, state } = importThenCatalog(trace, {});
    expect(qualified.decision, qualified.reasons.join(' ')).toBe('importable');
    const emitted = readFileSync(path.join(root, written!.trace), 'utf8');
    expect(emitted).not.toMatch(/alice/u);
    const parsed = JSON.parse(emitted) as { messages: string; windows: string };
    const [tool, assistant] = parsed.messages.split('\n').map((line) => JSON.parse(line) as { content: string });
    expect(tool!.content).toBe('Exported conversation to <chemin>');
    expect(JSON.parse(assistant!.content)).toEqual({ status: 'completed', file: '<chemin>', etiquette: 'ETIQUETTE-012' });
    expect(parsed.windows).toBe('<chemin>');
    // A string left unchanged keeps its bytes: the layout of the document stays.
    expect(emitted).toMatch(/^\{\n {2}"messages": "/u);
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });

  it('masks a path or a name that JSON escapes hide, once decoded as the catalogue reads it, and a quoted raw path as written', () => {
    // Before the fix, the masking read the JSON as written: `\/home\/alice` and `b\u006fb` went through.
    const escaped = '{"capture":"pipe","exitCode":0,"stdout":"\\u00c9crit dans \\/home\\/alice\\/qa\\/out.txt par b\\u006fb\\nETIQUETTE-012"}\n';
    const first = importThenCatalog(escaped, {}, { privateNames: ['bob'] });
    expect(first.qualified.decision, first.qualified.reasons.join(' ')).toBe('importable');
    const emitted = readFileSync(path.join(first.root, first.written!.trace), 'utf8');
    expect((JSON.parse(emitted) as { stdout: string }).stdout).toBe('Écrit dans <chemin> par <nom>\nETIQUETTE-012');
    expect(first.state).toBe('vrai');
    // A quoted Windows path of a raw stdout is no JSON string (`\U` is no escape): it is masked as written.
    const raw = importThenCatalog('Copie vers "C:\\Users\\alice\\qa\\out.txt" faite\nETIQUETTE-012\n', {}, {}, 0);
    expect(raw.qualified.decision, raw.qualified.reasons.join(' ')).toBe('importable');
    const envelope = JSON.parse(readFileSync(path.join(raw.root, raw.written!.trace), 'utf8')) as { stdout: string };
    expect(envelope.stdout).toBe('Copie vers "<chemin>" faite\nETIQUETTE-012\n');
    expect(raw.state).toBe('vrai');
  });

  it('refuses an effect left with nothing but masked data', () => {
    for (const [trace, observed] of [[labeled('Pair bobhost joint\n'), 'bobhost'], [labeled('Écrit : /home/alice/qa/out.txt\n'), '/home/alice/qa/out.txt']] as const) {
      const { qualified } = importThenCatalog(trace, { observed: [observed], summary: 'Lecture réelle.' }, { privateNames: ['bobhost'] });
      expect(qualified.decision, observed).toBe('refuse');
      expect(qualified.reasons.join(' '), observed).toMatch(/effet perdu au masquage des données personnelles/u);
    }
  });
});

describe('input echo removed at any depth by both readers', () => {
  const input = (effect: string): string => `effet promis présent seulement dans l’entrée de la trace : « ${effect} ».`;
  // A truncated JSON is not an output: its text is read as raw text, tied to no output.
  const unlabeled = (effect: string): string => `effet promis présent seulement dans du texte que la lecture ne rattache à aucune sortie : « ${effect} » `
    + '(texte brut hors JSON, ou JSON sérialisé au-delà de quatre niveaux : il faut une sortie étiquetée, par le relevé de la recette ou un champ JSON).';

  it.each([
    ['a request nested in a body', `${JSON.stringify({ request: { body: { messages: [{ role: 'user', content: 'TEMOIN-ENTREE-JSON' }] } }, response: { error: 'Fournisseur indisponible' } })}\n`, 'TEMOIN-ENTREE-JSON', input],
    ['a request serialized inside a log string', `${JSON.stringify({ log: JSON.stringify({ request: { prompt: 'TEMOIN-CHAINE' } }), response: 'erreur' })}\n`, 'TEMOIN-CHAINE', input],
    ['a user message without any request key', `${JSON.stringify({ messages: [{ role: 'user', content: 'TEMOIN-ROLE' }], error: 'Fournisseur indisponible' })}\n`, 'TEMOIN-ROLE', input],
    ['a system message', `${JSON.stringify({ conversation: [{ content: 'TEMOIN-SYSTEME', role: 'system' }], status: 500 })}\n`, 'TEMOIN-SYSTEME', input],
    ['a truncated request', '{"prompt":{"text":"TEMOIN-TRONQUE"', 'TEMOIN-TRONQUE', unlabeled],
    ['a truncated request ending with a new line', '{"input":{"messages":["TEMOIN-TRONQUE-2"\n', 'TEMOIN-TRONQUE-2', unlabeled],
    ['a command line inside a PTY capture', `${JSON.stringify({ pty: '$ buddy -p "Réponds TEMOIN-PTY"\nErreur du fournisseur\n' })}\n`, 'TEMOIN-PTY',
      (effect: string) => `effet promis montré seulement par une capture de terminal : « ${effect} » (la saisie s’y mêle à la sortie : il faut une sortie écrite à part).`],
  ])('refuses an effect found only in %s', (_label, trace, effect, reason) => {
    const { qualified, state } = importThenCatalog(trace, { summary: `Le programme a répondu « ${effect} ».`, observed: [effect] });
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain(reason(effect));
    // The catalogue reads the same trace the same way, digest checked.
    const root = emptyCatalogRoot();
    put(root, 'docs/preuves/traces/t.txt', trace);
    put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature', artifact: 'docs/preuves/traces/t.txt', artifactSha256: sha(trace), observed: [effect] })));
    expect(state).toBe('inconnu');
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : la trace ne montre pas l’effet déclaré ou ne correspond plus à son empreinte.']);
  });

  it.each([
    ['an answer next to its prompt', `${JSON.stringify({ request: { prompt: 'dis PONG-OK' }, response: { text: 'PONG-OK' } })}\n`, 'PONG-OK'],
    ['an assistant message after the user one', `${JSON.stringify({ messages: [{ role: 'user', content: 'dis PONG' }, { role: 'assistant', content: 'REPONSE-ASSISTANT' }] })}\n`, 'REPONSE-ASSISTANT'],
    ['a tool result inside a string that also holds the call', `${JSON.stringify({ log: JSON.stringify({ arguments: { path: 'a.txt' }, result: 'CONTENU-LU' }) })}\n`, 'CONTENU-LU'],
    ['an output line with an unmatched quote', labeled('Il a dit "bonjour\nRESULTAT-TEXTE\n'), 'RESULTAT-TEXTE'],
    ['an accented excerpt written in another Unicode form', labeled('Évaluation terminée\n'.normalize('NFD')), 'Évaluation terminée'],
  ])('still accepts %s', (_label, trace, effect) => {
    const { qualified, catalog, state } = importThenCatalog(trace, { summary: `Réponse « ${effect} ».`, observed: [effect] });
    expect(qualified.reasons).toEqual([]);
    expect(qualified.decision).toBe('importable');
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });
});

describe('not attempted proofs in the catalogue', () => {
  // A verified proof (digest and re-read excerpt): only the not attempted case keeps it unknown.
  function recordIn(root: string, overrides: Record<string, unknown>, trace = labeled('Prérequis manquant\n')): void {
    put(root, 'docs/preuves/traces/t.txt', trace);
    put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature', artifact: 'docs/preuves/traces/t.txt',
      artifactSha256: sha(trace), observed: ['Prérequis manquant'], ...overrides })));
  }

  it.each([
    ['NON TESTÉ : clé absente.', 'failed'],
    ['Not tested: no token.', 'passed'],
    ['Prévol : commande non exécutée faute de dépendance.', 'failed'],
    ['Échec : le parcours n’a pas été lancé, Ollama absent.', 'failed'],
    ['NON EXÉCUTÉ : prérequis absent.'.normalize('NFD'), 'failed'],
  ])('keeps « %s » (%s) unknown in the catalogue and says why', (summary, result) => {
    const root = emptyCatalogRoot();
    recordIn(root, { summary, result });
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : cas non tenté, à garder inconnu.']);
  });

  it('keeps a not attempted proof of the inventory unknown too', () => {
    const root = emptyCatalogRoot();
    const trace = labeled('Prérequis manquant\n');
    put(root, 'docs/preuves/traces/t.txt', trace);
    const inventory = JSON.parse(readFileSync(path.join(root, 'docs/catalog/inventory.json'), 'utf8')) as { features: Array<Record<string, unknown>> };
    inventory.features[0]!.proofs = [{ kind: 'field', result: 'failed', date: '2026-12-06T20:00:00Z', revision: REVISION,
      artifact: 'docs/preuves/traces/t.txt', artifactSha256: sha(trace), observed: ['Prérequis manquant'], summary: 'Échec : cas non tenté, clé absente.' }];
    put(root, 'docs/catalog/inventory.json', JSON.stringify(inventory));
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (inventaire:feature) : cas non tenté, à garder inconnu.']);
  });

  it.each([
    ['Prévol : commande non exécutée faute de dépendance.', 'Prévol\nDépendance indisponible\n', ['Dépendance indisponible']],
    ['NON EXÉCUTÉ : prérequis absent, « Prérequis manquant ».'.normalize('NFD'), 'Prérequis manquant\n', undefined],
    ['Failure: the command was not run because the key is missing, « key missing ».', 'key missing\n', undefined],
  ])('refuses at import « %s » filed as failed', (summary, trace, observed) => {
    const { qualified, state } = importThenCatalog(trace, { result: 'failed', summary, observed });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toMatch(/^Cas non tenté rangé failed/u);
    expect(state).toBe('inconnu');
  });

  it.each([
    'La commande a échoué : « exit=1 ».',
    'Échec : le binaire reste non exécutable, « exit=1 ».',
    'Échec réel après exécution : la clé non exécutée par le sandbox est refusée, « exit=1 ».',
  ])('keeps the real failure « %s » importable and false', (summary) => {
    const { qualified, state } = importThenCatalog(labeled('exit=1\n'), { result: 'failed', summary });
    expect(qualified).toMatchObject({ decision: 'importable', observedResult: 'failed' });
    expect(state).toBe('faux');
  });
});

describe('lane and prerequisites of an importable proof', () => {
  it('keeps the declared lane and prerequisites and says so', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ prerequisites: ['Ollama CPU'] }));
    expect(result).toMatchObject({ lane: 'cli-headless', laneOrigin: 'déclarée', prerequisites: 'Ollama CPU', prerequisitesOrigin: 'déclarés' });
  });

  it('reads the environment header of the summary when no field declares it', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({
      featureId: 'cli:git', pathUsed: undefined, prerequisites: undefined,
      summary: 'Linux x64, Node 24.22.3, HOME isolé, dépôt Git + remote bare locaux, Ollama privé CPU (qwen3:4b-instruct, size_vram: 0). Refus propre : « ETIQUETTE-012 ».',
    }));
    expect(result.decision).toBe('importable');
    expect(result.lane).toBe('cli-headless');
    expect(result.laneOrigin).toBe('résumé');
    expect(result.prerequisites).toBe('Linux x64, Node 24.22.3, HOME isolé, dépôt Git + remote bare locaux, Ollama privé CPU (qwen3:4b-instruct, size_vram: 0)');
    expect(result.prerequisitesOrigin).toBe('résumé');
  });

  it.each([
    ['PTY --permission-mode plan : modale puis « ETIQUETTE-012 ».', 'cli-pty-interactive'],
    ['MCP (mcp serve --allow-write) : « ETIQUETTE-012 ».', 'mcp-stdio'],
    ['Serveur 127.0.0.1:3811 : POST /api/chat -> « ETIQUETTE-012 ».', 'http-loopback'],
    ['Contre-vérification : CLI : « ETIQUETTE-012 ».', 'cli-headless'],
  ])('reads the lane of « %s »', (summary, lane) => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ featureId: 'tool:x', pathUsed: undefined, summary }));
    expect(result.lane).toBe(lane);
    expect(result.laneOrigin).toBe('résumé');
  });

  it('keeps a CLI command on the CLI lane when its summary reports an HTTP error', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({
      featureId: 'cli:git', pathUsed: undefined, summary: 'Linux x64. Le tour échoue (HTTP 400) : « ETIQUETTE-012 ».',
    }));
    expect(result.lane).toBe('cli-headless');
  });

  it.each([['Linux x64, serveur 127.0.0.1:18911 : « ETIQUETTE-012 ».', 'http-loopback']])('reads the server lane of « %s »', (summary, lane) => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ featureId: 'http:chat', pathUsed: undefined, summary }));
    expect(result.lane).toBe(lane);
    expect(result.laneOrigin).toBe('résumé');
  });

  it('adds the summary header to a declared model and leaves an unknown environment empty', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const withModel = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({
      model: 'qwen3:4b', prerequisites: undefined, summary: 'Linux x64, HOME isolé : « ETIQUETTE-012 ».',
    }));
    expect(withModel.prerequisites).toBe('qwen3:4b ; Linux x64, HOME isolé');
    expect(withModel.prerequisitesOrigin).toBe('déclarés et résumé');
    const bare = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ featureId: 'tool:x', pathUsed: undefined, prerequisites: undefined }));
    expect(bare).toMatchObject({ lane: null, laneOrigin: null, prerequisites: null, prerequisitesOrigin: null });
  });

  it('masks personal absolute paths and skips JSON excerpts of the result', () => {
    const root = lot();
    // The summary quotes the JSON result: the trace shows it, as every quoted effect is re-read. Its path is relative,
    // as a personal absolute path quoted as an effect would be lost at masking.
    put(root, 'LIVRABLES/traces/read.txt', `${POSITIVE_TRACE}{ "kind": "image_edit_result", "image": "fixture/.codebuddy/x.png" }\n`);
    const result = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({
      summary: 'LM Resizer (host): /home/alice/.local/bin/lm-resizer, HOME isolé sous /data/bob/qa/home et C:\\Users\\carol\\qa. '
        + '{ "kind": "image_edit_result", "image": "fixture/.codebuddy/x.png" } ; Linux x64 /root/bin : « ETIQUETTE-012 ».',
      observed: ['ETIQUETTE-012'], prerequisites: undefined,
    }));
    expect(result.decision).toBe('importable');
    expect(result.prerequisites).toBe('LM Resizer (host): <chemin>, HOME isolé sous <chemin> et <chemin> ; Linux x64 <chemin>');
    expect(result.prerequisites).not.toMatch(/alice|bob|carol|image_edit_result/u);
  });
});

describe('lane and prerequisites required before import', () => {
  const SOURCE = 'LIVRABLES/preuves/read.json';
  const ENV_TRACE = 'Node v24.22.3 linux x64\nHOME=/home/alice/qa/home\n$ buddy mcp serve --allow-write\nETIQUETTE-012\n';

  it('refuses a candidate whose lane is unknown and asks for its qualification', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, SOURCE, base({ featureId: 'tool:x', pathUsed: undefined }));
    expect(result.decision).toBe('refuse');
    expect(result.manifest).toBeNull();
    expect(result.reasons.join(' ')).toMatch(/voie absente : à qualifier avant import/u);
  });

  it('refuses a candidate whose prerequisites are unknown and asks for its qualification', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const result = qualifyProofCandidate(root, SOURCE, base({ prerequisites: undefined }));
    expect(result.decision).toBe('refuse');
    expect(result.manifest).toBeNull();
    expect(result.reasons.join(' ')).toMatch(/prérequis absents : à qualifier avant import/u);
  });

  it('completes the lane and prerequisites from a complement whose every excerpt is in the trace', () => {
    const root = lot();
    putRecorded(root, 'LIVRABLES/traces/read.txt', ENV_TRACE);
    const complements = new Map([[SOURCE, {
      lane: 'mcp-stdio', prerequisites: 'Linux x64, Node 24.22.3, HOME isolé sous /home/alice/qa',
      evidence: ['Node v24.22.3 linux x64', 'buddy mcp serve', 'HOME=/home/alice/qa/home'],
    }]]);
    const result = qualifyProofCandidate(root, SOURCE, base({ featureId: 'tool:x', pathUsed: undefined, prerequisites: undefined }), { complements });
    expect(result).toMatchObject({
      decision: 'importable', lane: 'mcp-stdio', laneOrigin: 'complément',
      prerequisites: 'Linux x64, Node 24.22.3, HOME isolé sous <chemin>', prerequisitesOrigin: 'complément',
    });
    expect(result.manifest).toMatchObject({ lane: 'mcp-stdio', prerequisites: 'Linux x64, Node 24.22.3, HOME isolé sous <chemin>' });
    expect(result.complement).toEqual(['Node v24.22.3 linux x64', 'buddy mcp serve', 'HOME=<chemin>']);
  });

  it('refuses a complement that the trace does not attest, or that brings no excerpt', () => {
    const root = lot();
    putRecorded(root, 'LIVRABLES/traces/read.txt', ENV_TRACE);
    const candidate = base({ featureId: 'tool:x', pathUsed: undefined, prerequisites: undefined });
    for (const evidence of [['Node v22.1.0'], []]) {
      const complements = new Map([[SOURCE, { lane: 'mcp-stdio', prerequisites: 'Linux x64', evidence }]]);
      const result = qualifyProofCandidate(root, SOURCE, candidate, { complements });
      expect(result.decision, evidence.join()).toBe('refuse');
      expect(result.lane, evidence.join()).toBeNull();
      expect(result.reasons.join(' '), evidence.join()).toMatch(/complément non attesté par la trace/u);
    }
  });

  it('never replaces a declared lane or declared prerequisites by a complement', () => {
    const root = lot();
    putRecorded(root, 'LIVRABLES/traces/read.txt', ENV_TRACE);
    const complements = new Map([[SOURCE, { lane: 'mcp-stdio', prerequisites: 'autre', evidence: ['buddy mcp serve'] }]]);
    const result = qualifyProofCandidate(root, SOURCE, base({}), { complements });
    expect(result).toMatchObject({ decision: 'importable', lane: 'cli-headless', laneOrigin: 'déclarée', prerequisites: 'Linux x64, Node 24, HOME isolé', prerequisitesOrigin: 'déclarés' });
  });

  it('gives the catalogue back a summary without any personal path', () => {
    const { qualified, catalog } = importThenCatalog(POSITIVE_TRACE, {
      summary: 'MCP image_edit : fichier /data/bob/qa/fixture/.codebuddy/out.png écrit, « ETIQUETTE-012 ».',
    });
    expect(qualified.decision).toBe('importable');
    // The emitted manifest keeps the masked summary as a note; the catalogue publishes the canonical wording of the re-read effects.
    expect(qualified.manifest?.summary).toBe('MCP image_edit : fichier <chemin> écrit, « ETIQUETTE-012 ».');
    const feature = catalog.features[0]!;
    expect(feature.lastProof?.summary).toBe('Effet relu dans la trace : « ETIQUETTE-012 ».');
    expect(feature.latestEvidence?.summary).toBe(feature.lastProof?.summary);
    expect(JSON.stringify(catalog)).not.toMatch(/bob/u);
  });
});

describe('import list command', () => {
  const COMMAND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/catalog/qualify-proofs.ts');

  it('applies the complements, emits the manifests and the catalogue reads them without warning', () => {
    const base_ = lot();
    put(base_, 'lot-a/LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    putRecorded(base_, 'lot-a/LIVRABLES/traces/mcp.txt', 'Node v24.22.3 linux x64\n$ buddy mcp serve\nETIQUETTE-012\n');
    put(base_, 'lot-a/LIVRABLES/preuves/read.json', JSON.stringify(base({ featureId: 'feature' })));
    put(base_, 'lot-a/LIVRABLES/preuves/mcp.json', JSON.stringify(base({
      featureId: 'feature', artifact: 'LIVRABLES/traces/mcp.txt', pathUsed: undefined, prerequisites: undefined,
      summary: 'Outil appelé depuis /data/alice/qa : « ETIQUETTE-012 ».',
    })));
    const complements = path.join(base_, 'complements.json');
    writeFileSync(complements, JSON.stringify([{ source: 'lot-a/LIVRABLES/preuves/mcp.json', lane: 'mcp-stdio', prerequisites: 'Linux x64, Node 24.22.3', evidence: ['Node v24.22.3 linux x64', 'buddy mcp serve'] }]));
    const destination = emptyCatalogRoot();
    const list = path.join(base_, 'liste.json');
    const run = spawnSync(process.execPath, ['--import', 'tsx', COMMAND, '--base', base_, '--lot', 'lot-a', '--complements', complements,
      '--emit', destination, '--json', list], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ total: 2, importable: 2, refuse: 0, inconnu: 0 });
    const rows = (JSON.parse(readFileSync(list, 'utf8')) as { rows: Array<{ source: string; laneOrigin: string; emitted: { manifest: string } | null }> }).rows;
    expect(rows.find((row) => row.source.endsWith('mcp.json'))?.laneOrigin).toBe('complément');
    expect(rows.every((row) => row.emitted !== null)).toBe(true);
    const catalog = buildCatalog({ root: destination, revision: REVISION });
    expect(catalog.warnings).toEqual([]);
    expect(catalog.features[0]!.states.testedInSituation).toBe('vrai');
    expect(JSON.stringify(catalog)).not.toMatch(/alice/u);
  });

  it('masks the login and the host of the operator by default, and each --private-name', () => {
    let login = '';
    try { login = userInfo().username; } catch { /* no account name on this system */ }
    const host = hostname();
    const names = [login, host, host.split('.')[0] ?? ''].filter((name) => name.length >= 3 && name.toLowerCase() !== 'localhost');
    const base_ = lot();
    putRecorded(base_, 'lot-a/LIVRABLES/traces/read.txt', `${names.map((name) => `vu : ${name}`).join('\n')}\n[pair [Nom-Extra]]\nETIQUETTE-012\n`);
    put(base_, 'lot-a/LIVRABLES/preuves/read.json', JSON.stringify(base({ featureId: 'feature' })));
    const destination = emptyCatalogRoot();
    const run = spawnSync(process.execPath, ['--import', 'tsx', COMMAND, '--base', base_, '--lot', 'lot-a', '--private-name', 'Nom-Extra',
      '--emit', destination], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ total: 1, importable: 1, refuse: 0, inconnu: 0 });
    const emitted = readFileSync(path.join(destination, 'docs/preuves/traces', readdirSync(path.join(destination, 'docs/preuves/traces'))[0]!), 'utf8');
    expect(emitted).toContain('[pair [<nom>]]');
    for (const name of [...names, 'Nom-Extra']) expect(emitted.toLowerCase(), name).not.toContain(name.toLowerCase());
    expect(buildCatalog({ root: destination, revision: REVISION }).features[0]!.states.testedInSituation).toBe('vrai');
  });
});

describe('feature identifiers the catalogue knows', () => {
  it('refuses at import a feature identifier the catalogue does not show, and keeps a known one importable', () => {
    const root = lot();
    put(root, 'LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    const featureIds = new Set(['tool:read_file', 'cli-session']);
    const typo = qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({ featureId: 'cli-sesion' }), { featureIds });
    expect(typo).toMatchObject({ decision: 'refuse', observedResult: 'inconnu', manifest: null });
    expect(typo.reasons).toContain('fonctionnalité inconnue du catalogue : « cli-sesion ».');
    expect(qualifyProofCandidate(root, 'LIVRABLES/preuves/read.json', base({}), { featureIds }).decision).toBe('importable');
  });

  it('gives the recipe the curated and discovered identifiers the catalogue shows', () => {
    const root = emptyCatalogRoot();
    put(root, 'src/index.ts', "program.command('feature'); program.command('extra');");
    put(root, 'src/tools/metadata.ts', "export const TOOL_METADATA = [{ name: 'read_file' }];");
    const shown = buildCatalog({ root, revision: REVISION }).features.map((feature) => feature.id).sort();
    expect(shown).toEqual(['cli:extra', 'feature', 'tool:read_file']);
    expect([...catalogFeatureIds(root)].sort()).toEqual(shown);
  });

  it('warns about a proof of docs/preuves whose feature the catalogue does not show, instead of dropping it silently', () => {
    const root = emptyCatalogRoot();
    put(root, 'docs/preuves/traces/t.txt', POSITIVE_TRACE);
    // A verified proof: an unverified one is only asked to be requalified, whatever its feature.
    put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature-typo', artifact: 'docs/preuves/traces/t.txt', artifactSha256: sha(POSITIVE_TRACE) })));
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : fonctionnalité inconnue du catalogue « feature-typo ».']);
    expect(catalog.features.map((feature) => feature.id)).toEqual(['feature']);
  });

  it('refuses the unknown identifier in the import list command, against the catalogue it emits to', () => {
    const COMMAND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/catalog/qualify-proofs.ts');
    const base_ = lot();
    put(base_, 'lot-a/LIVRABLES/traces/read.txt', POSITIVE_TRACE);
    put(base_, 'lot-a/LIVRABLES/preuves/ok.json', JSON.stringify(base({ featureId: 'feature' })));
    put(base_, 'lot-a/LIVRABLES/preuves/typo.json', JSON.stringify(base({ featureId: 'featur' })));
    const destination = emptyCatalogRoot();
    const list = path.join(base_, 'liste.json');
    const run = spawnSync(process.execPath, ['--import', 'tsx', COMMAND, '--base', base_, '--lot', 'lot-a', '--emit', destination, '--json', list], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ total: 2, importable: 1, refuse: 1, inconnu: 0 });
    const rows = (JSON.parse(readFileSync(list, 'utf8')) as { rows: Array<{ source: string; reasons: string[] }> }).rows;
    expect(rows.find((row) => row.source.endsWith('typo.json'))?.reasons).toContain('fonctionnalité inconnue du catalogue : « featur ».');
    expect(buildCatalog({ root: destination, revision: REVISION }).warnings).toEqual([]);
  });
});

describe('a path that was not executed, told apart from an executed command that failed', () => {
  it.each([
    'Prévol : le scénario n’a pas pu être exécuté. « dépendance absente ».',
    'Prévol : le test n’a jamais été lancé, « dépendance absente ».',
    'Prévol : le parcours ne s’est pas lancé, « dépendance absente ».',
    'Échec : impossible de lancer la commande, « dépendance absente ».',
    'Failure: the scenario could not be run, « dépendance absente ».',
    'Failure: the command did not run, « dépendance absente ».',
    'Failure: unable to execute the test, « dépendance absente ».',
  ])('keeps « %s » filed as failed unknown at import and in the catalogue', (summary) => {
    const trace = labeled('Prévol : dépendance absente\n');
    const { qualified, state } = importThenCatalog(trace, { result: 'failed', summary, observed: ['dépendance absente'] });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toMatch(/^Cas non tenté rangé failed/u);
    expect(state).toBe('inconnu');
    const direct = catalogWith(trace, { result: 'failed', summary, observed: ['dépendance absente'] });
    expect(direct.state).toBe('inconnu');
    expect(direct.catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : cas non tenté, à garder inconnu.']);
  });

  it('keeps false an executed command that failed while a nested step of its JSON trace was skipped', () => {
    const trace = `${JSON.stringify({ result: 'failed', error: 'REVUE-ECHEC-17', steps: [{ name: 'nettoyage', result: 'skipped' }] })}\nexit=17\n`;
    const { qualified, catalog, state } = importThenCatalog(trace, {
      result: 'failed', summary: 'La commande s’est terminée avec le code 17 : « REVUE-ECHEC-17 ».', observed: ['REVUE-ECHEC-17'],
    });
    expect(qualified).toMatchObject({ decision: 'importable', observedResult: 'failed' });
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('faux');
  });

  it.each([
    ['a JSON document', `${JSON.stringify({ result: 'skipped', reason: 'dépendance absente' })}\n`],
    ['a pretty-printed JSON after a command line', `$ buddy doctor\n${JSON.stringify({ result: 'not_tested', steps: [{ result: 'passed' }], reason: 'dépendance absente' }, null, 2)}\n`],
    ['one line of a JSON Lines trace', `{"event":"start"}\n{"result":"untested","reason":"dépendance absente"}\n`],
  ])('keeps unknown a failed proof whose trace declares, at the top level of %s, a path not tested', (_label, trace) => {
    const { qualified, state } = importThenCatalog(trace, { result: 'failed', summary: 'Échec : « dépendance absente ».' });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toMatch(/la trace déclare un résultat non testé/u);
    expect(state).toBe('inconnu');
  });

  it('reads a trace of 40 000 lines opening a brace that never closes in linear time, on the unknown side', () => {
    // Before the shared budget, each line rescanned the rest of the trace: 51 s for this trace.
    const trace = `${Array.from({ length: 40_000 }, (_, index) => `{ ligne ${index} ouverte`).join('\n')}\n{"result":"skipped"}\n`;
    const started = performance.now();
    expect(notAttemptedReason('Échec', 'failed', trace)).toBe('la trace déclare un résultat non testé');
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it('keeps unknown a failed summary saying the tested binary was not executed for lack of a dependency, whatever else ran', () => {
    // The manifest cannot say whether « binaire officiel » is the path of the feature (provider-agy-cli runs the
    // official binary) or an auxiliary check: two readings of the same text, so the state stays unknown.
    for (const summary of [
      'La commande a rendu 17 : « REVUE-ECHEC-17 ». Binaire officiel non exécuté faute de dépendance.',
      'La commande a rendu 17 : « REVUE-ECHEC-17 ». Binaire testé non exécuté faute de dépendance.',
    ]) {
      // A labeled output without any exit code: the free text is what keeps the case not attempted.
      const { qualified, state } = importThenCatalog(labeled('REVUE-ECHEC-17\nexit=17\n'), { result: 'failed', summary, observed: ['REVUE-ECHEC-17'] });
      expect(qualified, summary).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
      expect(qualified.reasons[0], summary).toMatch(/^Cas non tenté rangé failed/u);
      expect(state, summary).toBe('inconnu');
    }
  });
});

describe('terminal prompts removed from the output by both readers', () => {
  // Each text is a labeled output: the prompt lines are removed inside it, the rest stays an output.
  it.each([
    ['a Bash prompt with user, host and directory', 'qa@bac:~$ commande-inexistante "REVUE-ATTENDUE-CLI"\nbash: commande-inexistante: command not found\nqa@bac:~$ exit $?\nexit\n\nexit=127\n'],
    ['a bracketed prompt', '[qa@bac depot]$ buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['a root prompt', 'root@bac:/srv# buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['a prompt after a virtual environment', '(venv) qa@bac:~/depot$ buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['a zsh prompt', 'qa@bac ~ % buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['a PowerShell prompt', 'PS C:\\depot> buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['a prompt of a starship-like shell', '~/depot ❯ buddy -p "REVUE-ATTENDUE-CLI"\nErreur du fournisseur\n'],
    ['an IPython input', 'In [3]: run("REVUE-ATTENDUE-CLI")\nNameError\n'],
  ])('refuses an effect found only in %s', (_label, text) => {
    const effect = 'REVUE-ATTENDUE-CLI';
    const { qualified, state } = importThenCatalog(labeled(text), { summary: `La réponse affiche « ${effect} ».`, observed: [effect] });
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain(`effet promis présent seulement dans l’entrée de la trace : « ${effect} ».`);
    expect(state).toBe('inconnu');
  });

  it.each([
    ['a percentage', 'Progression 50% REVUE-SORTIE\n'],
    ['a comparison', 'seuil > 3 : REVUE-SORTIE\n'],
    ['a Markdown heading', '# REVUE-SORTIE\n'],
    ['a quoted mail line', '> REVUE-SORTIE\n'],
    ['an e-mail address followed by text', 'envoyé à qa@bac.local : REVUE-SORTIE\n'],
  ])('keeps an effect of the output that only looks like %s', (_label, text) => {
    const { qualified, state } = importThenCatalog(labeled(text), { summary: 'Sortie « REVUE-SORTIE ».', observed: ['REVUE-SORTIE'] });
    expect(qualified.reasons).toEqual([]);
    expect(state).toBe('vrai');
  });

  // Input box of the Code Buddy terminal interface: a long prompt wraps on the next lines of the box.
  const inkBox = (prompt: string[], answer: string): string => [
    '  ╭──────────────────────────────',
    '  │ Message                                   Ready │',
    `  │ ❯ ${prompt[0]}     │`,
    ...prompt.slice(1).map((line) => `  │   ${line}     │`),
    '  ╰──────────────────────────────',
    '',
    '──────────── Code Buddy ────────────',
    ' ⏺ Peer "a" → peer.chat-session.continue OK (512ms):',
    `   {\n     "text": "${answer}",\n     "finishReason": "stop"\n   }`,
    '',
  ].join('\n');

  it('refuses an effect found only on a wrapped line of the input box', () => {
    const trace = inkBox(['/fleet send a peer.chat-session.continue {"sessionId":"s1","prompt":"Retiens ceci : mon animal est', 'REVUE-BOITE. Reponds OK.","maxTokens":30} --timeout 400000'], 'OK');
    const { qualified, state } = importThenCatalog(trace, { summary: 'La réponse affiche « REVUE-BOITE ».', observed: ['REVUE-BOITE'] });
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain('effet promis présent seulement dans l’entrée de la trace : « REVUE-BOITE ».');
    expect(state).toBe('inconnu');
  });

  it('keeps the answer printed after the input box once the wrapped prompt is removed', () => {
    const trace = inkBox(['/fleet send a peer.chat-session.continue {"sessionId":"s1","prompt":"Quel est mon animal ? Reponds par le', 'mot.","maxTokens":30} --timeout 400000'], 'REVUE-GIRAFE');
    const { qualified, state } = importThenCatalog(trace, { summary: 'La réponse affiche « REVUE-GIRAFE ».', observed: ['REVUE-GIRAFE'] });
    expect(qualified.reasons).toEqual([]);
    expect(state).toBe('vrai');
  });
});


describe('every effect the summary quotes, next to the declared excerpts', () => {
  const SUMMARY = 'Lecture « sessions lues : 1 », puis suppression confirmée « 3 sessions supprimées ».';

  it('refuses at import a summary quoting an effect that neither the excerpts nor the trace show', () => {
    const { qualified, state } = importThenCatalog(labeled('sessions lues : 1\nexit=0\n'), { summary: SUMMARY, observed: ['sessions lues : 1'] });
    expect(qualified.decision).toBe('refuse');
    expect(qualified.missing).toEqual(['3 sessions supprimées']);
    expect(qualified.reasons).toContain('effet promis absent de l’artefact : « 3 sessions supprimées ».');
    expect(state).toBe('inconnu');
  });

  it('ignores in the catalogue a proof whose summary quotes an effect the trace does not show, even with observed', () => {
    const { catalog, state } = catalogWith(labeled('sessions lues : 1\nexit=0\n'), { summary: SUMMARY, observed: ['sessions lues : 1'] });
    expect(state).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : la trace ne montre pas l’effet déclaré ou ne correspond plus à son empreinte.']);
  });

  it('emits the declared excerpts followed by the quoted effects, all re-read', () => {
    const { qualified, catalog, state } = importThenCatalog(POSITIVE_TRACE, { observed: ['LIGNE-HAUTE'] });
    expect(qualified.decision).toBe('importable');
    expect(qualified.observed).toEqual(['LIGNE-HAUTE', 'ETIQUETTE-012']);
    expect(qualified.manifest).toMatchObject({ observed: ['LIGNE-HAUTE', 'ETIQUETTE-012'] });
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
  });
});

// Counter-examples of the fourth review (reprise-1/reprise-1/reprise-1/revue/LIVRABLES/sondes), byte for byte.
const REVIEW_OSC_CAPTURE = '\u001b[?2004h\u001b]0;qa@bac:~\u0007qa@bac:~$ commande-inexistante "REVUE-ATTENDUE-CLI"\r\n\u001b[?2004l\rbash: commande-inexistante: command not found\r\n'
  + 'exit $?\r\n\u001b[?2004h\u001b]0;qa@bac:~\u0007qa@bac:~$ \u001b[Kexit $?\r\n\u001b[?2004l\rexit\r\n\nexit=127\n';
const REVIEW_ANNEX_TRACE = '{"result":"failed","error":"REVUE-ECHEC-17","exitCode":17,"comparaisons":[{"nom":"binaire officiel","result":"skipped"}]}\nexit=17\n';
const REVIEW_ANNEX_SUMMARY = 'Le parcours testé a effectivement tourné. Son code de sortie est 17 : « REVUE-ECHEC-17 ». '
  + 'Contrôle de comparaison uniquement : binaire officiel non exécuté faute de dépendance.';
const REVIEW_ENVELOPE_TRACE = `${JSON.stringify({ result: 'unknown', checks: [{ name: 'parcours', result: 'not_tested' }], diagnostic: 'Prérequis de pairing absent' }, null, 2)}\n`;

/** The catalogue fed directly with one manifest of docs/preuves, as a reviewer copies a probe there. */
function catalogWith(trace: string, overrides: Record<string, unknown>) {
  const root = emptyCatalogRoot();
  put(root, 'docs/preuves/traces/t.txt', trace);
  put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature', artifact: 'docs/preuves/traces/t.txt', artifactSha256: sha(trace), ...overrides })));
  const catalog = buildCatalog({ root, revision: REVISION });
  return { catalog, state: catalog.features[0]!.states.testedInSituation };
}

describe('result of the path stated by the trace, never decided by the free text', () => {
  it('reproduces the probes of the review byte for byte', () => {
    expect(sha(REVIEW_OSC_CAPTURE)).toBe('2e7882ca399a7b3ed8e9d9ddfc72f07c07ec3e271e20e58da2220eefb64e09df');
    expect(sha(REVIEW_ANNEX_TRACE)).toBe('580585cf28df7565e634cf01d1484afbb95fe817474ca0836a3cae2a1d4ee209');
    expect(sha(REVIEW_ENVELOPE_TRACE)).toBe('1e323d256686c4fc3c688f870dd3ee8f14b9847170b5bd5b58eb858fecb4b1fc');
  });

  it.each([
    'Prévol : le scénario n’a pas pu être exécuté. « dépendance absente ».',
    'Prévol : le test n’a jamais été lancé, « dépendance absente ».',
    'Preflight: the scenario could not be run, « dépendance absente ».',
    'Prévol : commande non exécutée faute de dépendance, « dépendance absente ».',
  ])('keeps « %s » filed as passed unknown at import and in the catalogue', (summary) => {
    const trace = labeled('Prévol : dépendance absente\n');
    const { qualified, state } = importThenCatalog(trace, { result: 'passed', summary, observed: ['dépendance absente'] });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toMatch(/^Cas non tenté rangé passed/u);
    expect(state).toBe('inconnu');
    const direct = catalogWith(trace, { result: 'passed', summary, observed: ['dépendance absente'] });
    expect(direct.state).toBe('inconnu');
    expect(direct.catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : cas non tenté, à garder inconnu.']);
  });

  it('keeps importable a success whose summary only names an aspect left untested', () => {
    const summary = 'Lecture réelle : « ETIQUETTE-012 » affiché. Rafraîchissement OAuth réel non testé (sans compte tiers).';
    const { qualified, state } = importThenCatalog(POSITIVE_TRACE, { summary });
    expect(qualified).toMatchObject({ decision: 'importable', observedResult: 'passed' });
    expect(state).toBe('vrai');
  });

  it.each([
    ['failed', 'the envelope of the review', REVIEW_ENVELOPE_TRACE],
    ['passed', 'the envelope of the review', REVIEW_ENVELOPE_TRACE],
    ['failed', 'a top-level not tested result', `${JSON.stringify({ result: 'not_tested', diagnostic: 'Prérequis de pairing absent' })}\n`],
    ['failed', 'a nested not tested path without top-level result', `${JSON.stringify({ checks: [{ name: 'parcours', result: 'not_tested' }], diagnostic: 'Prérequis de pairing absent' })}\n`],
    ['failed', 'a nested unknown path without top-level result', `${JSON.stringify({ checks: [{ name: 'parcours', result: 'unknown' }], diagnostic: 'Prérequis de pairing absent' })}\n`],
    ['failed', 'a top-level error that is neither passed nor failed', `${JSON.stringify({ result: 'error', diagnostic: 'Prérequis de pairing absent' })}\n`],
  ])('keeps %s unknown when the trace states no passed or failed result for the path: %s', (result, _label, trace) => {
    const overrides = { result, summary: 'Prévol du pairing : « Prérequis de pairing absent ».', observed: ['Prérequis de pairing absent'] };
    const { qualified, state } = importThenCatalog(trace, overrides);
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toMatch(new RegExp(`^Cas non tenté rangé ${result} : à garder inconnu \\(la trace déclare`, 'u'));
    expect(state).toBe('inconnu');
    expect(catalogWith(trace, overrides).state).toBe('inconnu');
  });

  it('keeps unknown a proof whose trace states the opposite result at the top level', () => {
    const trace = `${JSON.stringify({ result: 'failed', exitCode: 1, error: 'ETIQUETTE-012' })}\n`;
    const { qualified, state } = importThenCatalog(trace, { result: 'passed', observed: ['ETIQUETTE-012'] });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(qualified.reasons[0]).toBe('Résultat contredit par la trace : à garder inconnu (la trace déclare « failed » au premier niveau, le manifeste « passed »).');
    expect(state).toBe('inconnu');
    const direct = catalogWith(trace, { result: 'passed', observed: ['ETIQUETTE-012'] });
    expect(direct.catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/t.json) : résultat contredit par la trace, à garder inconnu.']);
  });

  it('keeps false the failure the trace attests with the exit code of the path, whatever the free text says of an annex check', () => {
    const overrides = { result: 'failed', summary: REVIEW_ANNEX_SUMMARY, observed: ['REVUE-ECHEC-17'] };
    const { qualified, catalog, state } = importThenCatalog(REVIEW_ANNEX_TRACE, overrides);
    expect(qualified.reasons).toEqual([]);
    expect(qualified).toMatchObject({ decision: 'importable', observedResult: 'failed' });
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('faux');
    const direct = catalogWith(REVIEW_ANNEX_TRACE, overrides);
    expect(direct.catalog.warnings).toEqual([]);
    expect(direct.state).toBe('faux');
  });

  it.each([
    ['without the exit code of its command', `${JSON.stringify({ result: 'failed', error: 'REVUE-ECHEC-17' })}\n`],
    ['in plain text, where an exit line may belong to any command', 'REVUE-ECHEC-17\nexit=17\n'],
  ])('lets the free text keep unknown a failure the trace states %s', (_label, trace) => {
    const { qualified, state } = importThenCatalog(trace, { result: 'failed', summary: REVIEW_ANNEX_SUMMARY, observed: ['REVUE-ECHEC-17'] });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(state).toBe('inconnu');
  });

  it('keeps unknown an attested result whose summary opens on « NON TESTÉ »', () => {
    const { qualified, state } = importThenCatalog(REVIEW_ANNEX_TRACE, { result: 'failed', summary: 'NON TESTÉ : « REVUE-ECHEC-17 ».', observed: ['REVUE-ECHEC-17'] });
    expect(qualified).toMatchObject({ decision: 'refuse', observedResult: 'inconnu' });
    expect(state).toBe('inconnu');
  });
});

describe('a terminal capture, read as no output by both readers whatever the prompt looks like', () => {
  const effect = 'REVUE-ATTENDUE-CLI';
  const inCapture = (excerpt: string): string => `effet promis montré seulement par une capture de terminal : « ${excerpt} » `
    + '(la saisie s’y mêle à la sortie : il faut une sortie écrite à part).';
  const ignored = 'Preuve ignorée (docs/preuves/t.json) : la trace ne montre pas l’effet déclaré ou ne correspond plus à son empreinte.';

  it('refuses the effect echoed after a terminal title, in the capture of the review', () => {
    const overrides = { summary: `La commande répond « ${effect} ».`, observed: [effect] };
    const { qualified, state } = importThenCatalog(REVIEW_OSC_CAPTURE, overrides);
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain(inCapture(effect));
    expect(state).toBe('inconnu');
    const direct = catalogWith(REVIEW_OSC_CAPTURE, overrides);
    expect(direct.state).toBe('inconnu');
    expect(direct.catalog.warnings).toEqual([ignored]);
  });

  it.each([
    ['a title ended by ST instead of BEL', `\u001b]0;qa@bac:~\u001b\\qa@bac:~$ buddy -p "${effect}"\r\nErreur du fournisseur\r\n`],
    ['an unlisted prompt inside the bracketed paste of the shell', `\u001b[?2004hλ buddy -p "${effect}"\r\n\u001b[?2004l\rErreur du fournisseur\r\n`],
    ['a bracketed paste left open at the end of the capture', `Erreur du fournisseur\r\n\u001b[?2004hλ buddy -p "${effect}"`],
    ['a title and an unlisted prompt, without bracketed paste', `\u001b]0;t\u0007λ buddy -p "${effect}"\r\nErreur du fournisseur\r\n`],
    ['keys typed ahead, echoed among the output of the previous command', `\u001b[?2004h$ sleep 1\r\n\u001b[?2004l\rbuddy -p "${effect}"\r\nErreur du fournisseur\r\n`],
    ['a screen rendered without any escape, its lines ended by CR-LF', `λ buddy -p "${effect}"\r\nErreur du fournisseur\r\n`],
    ['the capture of the review nested in a JSON report', `${JSON.stringify({ pty: REVIEW_OSC_CAPTURE })}\n`],
  ])('refuses an effect shown only by a terminal capture: %s', (_label, trace) => {
    const overrides = { summary: `La commande répond « ${effect} ».`, observed: [effect] };
    const { qualified, state } = importThenCatalog(trace, overrides);
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons).toContain(inCapture(effect));
    expect(state).toBe('inconnu');
    const direct = catalogWith(trace, overrides);
    expect(direct.state).toBe('inconnu');
    expect(direct.catalog.warnings).toEqual([ignored]);
  });

  it('refuses an effect inside a capture escaped as \\x1b in a string that is not strict JSON, read as no output', () => {
    // Not strict JSON: the whole line is raw text, tied to no output, before any question of capture.
    const trace = `{"pty": "\\x1b]0;t\\x07λ buddy -p \\"${effect}\\"\\r\\nErreur du fournisseur\\r\\n"}\n`;
    const overrides = { summary: `La commande répond « ${effect} ».`, observed: [effect] };
    const { qualified, state } = importThenCatalog(trace, overrides);
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons.join(' ')).toMatch(/ne rattache à aucune sortie/u);
    expect(state).toBe('inconnu');
    const direct = catalogWith(trace, overrides);
    expect(direct.state).toBe('inconnu');
    expect(direct.catalog.warnings).toEqual([ignored]);
  });

  it('refuses the request an interface displays on screen, as in a capture of interactive_shell', () => {
    const screen = '  ⏺ Tool\r\n    ⎿ __INTERACTIVE_SHELL_REQUEST__\r\n    Reason: CV handoff\r\n    Command: echo CV_SHELL_OK\r\n\r\n';
    const trace = `${JSON.stringify({ lot: 'shell', prompt: 'Ouvre un shell', screen })}\n`;
    const { qualified, state } = importThenCatalog(trace, { summary: 'Le shell s’ouvre : « echo CV_SHELL_OK ».', observed: ['echo CV_SHELL_OK'] });
    expect(qualified.reasons).toContain(inCapture('echo CV_SHELL_OK'));
    expect(state).toBe('inconnu');
  });

  it('reads nothing in a capture, not even what the shell printed after Enter', () => {
    const trace = '\u001b[?2004h\u001b]0;qa@bac:~\u0007λ buddy -p "Réponds"\r\n\u001b[?2004l\rREVUE-SORTIE-REELLE\r\n\u001b[?2004h\u001b]0;qa@bac:~\u0007λ exit\r\n\u001b[?2004l\r';
    const { qualified, state } = importThenCatalog(trace, { summary: 'La réponse affiche « REVUE-SORTIE-REELLE ».', observed: ['REVUE-SORTIE-REELLE'] });
    expect(qualified.reasons).toContain(inCapture('REVUE-SORTIE-REELLE'));
    expect(state).toBe('inconnu');
  });

  it('keeps unknown an effect shown only in a text with CR-LF line breaks, even an HTTP header (loss accepted)', () => {
    const trace = 'HTTP/1.1 403 Forbidden\r\nX-Request-ID: REVUE-EN-TETE\r\n\r\n{"error":"Forbidden"}';
    const { qualified, state } = importThenCatalog(trace, { summary: 'Refus : « REVUE-EN-TETE ».', observed: ['REVUE-EN-TETE'] });
    expect(qualified.reasons).toContain(inCapture('REVUE-EN-TETE'));
    expect(state).toBe('inconnu');
  });

  it('keeps an effect written outside the capture, in another field of the same report', () => {
    const trace = `${JSON.stringify({ pty: REVIEW_OSC_CAPTURE, sortie: 'REVUE-SORTIE-A-PART' })}\n`;
    const overrides = { summary: 'Le fichier relu contient « REVUE-SORTIE-A-PART ».', observed: ['REVUE-SORTIE-A-PART'] };
    const { qualified, catalog, state } = importThenCatalog(trace, overrides);
    expect(qualified.reasons).toEqual([]);
    expect(catalog.warnings).toEqual([]);
    expect(state).toBe('vrai');
    expect(catalogWith(trace, overrides).state).toBe('vrai');
  });
});

describe('what the catalogue publishes about a proof', () => {
  it('publishes for a re-read proof the canonical wording of its verified effects, never its free summary', () => {
    const summary = 'Lecture « sessions lues : 1 », puis suppression de trois sessions.';
    const trace = labeled('sessions lues : 1\nexit=0\n');
    const { qualified, catalog, state } = importThenCatalog(trace, { summary, observed: ['sessions lues : 1'] });
    expect(qualified.decision).toBe('importable');
    expect(state).toBe('vrai');
    expect(catalog.features[0]!.lastProof!.summary).toBe('Effet relu dans la trace : « sessions lues : 1 ».');
    expect(JSON.stringify(catalog)).not.toMatch(/suppression/u);
    expect(renderCatalogMarkdown(catalog)).not.toMatch(/suppression/u);
    const direct = catalogWith(trace, { summary, observed: ['sessions lues : 1'] });
    expect(direct.state).toBe('vrai');
    expect(JSON.stringify(direct.catalog)).not.toMatch(/suppression/u);
  });

  it('gives a failure its canonical wording among the reasons, never its free summary', () => {
    const summary = 'Le parcours a tourné : « REVUE-ECHEC-17 », et il a aussi effacé le cache.';
    const { catalog, state } = importThenCatalog(labeled('REVUE-ECHEC-17\nexit=17\n'), { result: 'failed', summary, observed: ['REVUE-ECHEC-17'] });
    expect(state).toBe('faux');
    expect(catalog.features[0]!.reasons).toContain('Échec observé : Effet relu dans la trace : « REVUE-ECHEC-17 ».');
    expect(JSON.stringify(catalog)).not.toMatch(/effacé/u);
    expect(renderCatalogMarkdown(catalog)).not.toMatch(/effacé/u);
  });

  it('lists every re-read effect, the declared excerpts first', () => {
    const { catalog } = importThenCatalog(POSITIVE_TRACE, { observed: ['LIGNE-HAUTE'] });
    expect(catalog.features[0]!.lastProof!.summary).toBe('Effets relus dans la trace : « LIGNE-HAUTE », « ETIQUETTE-012 ».');
  });

  it('publishes nothing of a proof without re-read fields: no state, no summary, a request to requalify it', () => {
    const root = emptyCatalogRoot();
    put(root, 'docs/preuves/traces/t.txt', POSITIVE_TRACE);
    put(root, 'docs/preuves/t.json', JSON.stringify(base({ featureId: 'feature', artifact: 'docs/preuves/traces/t.txt', summary: 'Résumé historique, sans relecture.' })));
    const catalog = buildCatalog({ root, revision: REVISION });
    const feature = catalog.features[0]!;
    expect(feature.states.testedInSituation).toBe('inconnu');
    expect(feature.lastProof).toBeNull();
    expect(feature.latestEvidence).toBeNull();
    expect(feature.reasons).toContain(UNVERIFIED_PROOF_REASON);
    expect(catalog.warnings).toEqual(['Preuve non vérifiée (docs/preuves/t.json) : sans empreinte d’artefact, à requalifier par l’importeur.']);
    expect(JSON.stringify(catalog)).not.toMatch(/Résumé historique/u);
    expect(renderCatalogMarkdown(catalog)).not.toMatch(/Résumé historique/u);
  });
});
