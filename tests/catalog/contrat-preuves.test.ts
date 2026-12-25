import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { qualifyProofCandidate, writeEmittedProof } from '../../src/catalog/proof-qualification.js';
import { pathResultProblem } from '../../src/catalog/proof-rules.js';
import {
  buildCatalog,
  currentCatalogSourceDigest,
  renderCatalogMarkdown,
  UNVERIFIED_PROOF_REASON,
} from '../../src/catalog/status.js';
import { checkEffects, readTrace } from '../../src/catalog/trace-reading.js';

/**
 * The independent probes of the 8/12 review (B2, B4, B5), replayed as
 * regressions with their exact bytes (`fixtures/sondes-revue-8dec/`), and the
 * contract they call for: a « vrai » comes only from a trace whose digest is
 * checked and whose output is read again, an exit code that disagrees with
 * the verdict or a status written by the user never yields « vrai », and a
 * manifest placed directly never publishes its free summary.
 */
const FIXTURES = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'sondes-revue-8dec'
);
const REVISION = 'e67126dfbf2c3f8355330dd76b34ae94416229dd';
const FEATURES = [
  'cli-heartbeat',
  'cli-identity',
  'cli-token',
  'cli-session',
  'cli-acp',
  'cli-groups',
  'cli-auth-profile',
  'provider-agy-cli',
  'cli-device',
];
const PROBES = [
  '01-code-non-nul.json',
  '02-prevol-contradiction.json',
  '03-pty-lf.json',
  '04-resume-sans-relecture.json',
  '05-entree-serialisee.json',
  '06-reponse-absente.json',
  '07-attestation-entree.json',
];
const roots: string[] = [];

type Group = 'revue' | 'temoin';
type Manifest = Record<string, unknown>;

function temporary(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function put(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const sha = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex');

/** Repository root whose inventory lists the features of the probes: each `sourceDigest` is computed on it, so it is correct. */
function catalogueRoot(): string {
  const root = temporary('contrat-catalogue-');
  put(root, 'src/index.ts', FEATURES.map((id) => `program.command('${id}');`).join('\n'));
  for (const id of FEATURES) put(root, `src/${id}.ts`, `export const feature = '${id}';\n`);
  put(
    root,
    'docs/catalog/inventory.json',
    JSON.stringify({
      schemaVersion: 1,
      features: FEATURES.map((id) => ({
        id,
        title: id,
        codePaths: [`src/${id}.ts`],
        entrypoint: {
          kind: 'cli',
          checks: [{ file: 'src/index.ts', contains: `program.command('${id}')` }],
        },
      })),
    })
  );
  return root;
}

function manifest(group: Group, name: string): Manifest {
  return JSON.parse(readFileSync(path.join(FIXTURES, group, 'preuves', name), 'utf8')) as Manifest;
}

/** Exact bytes of a probe trace; `.trace` stands for the `.txt` of the lot (Git ignores `*.txt`). */
function traceBytes(group: Group, artifactName: string): Buffer {
  return readFileSync(
    path.join(FIXTURES, group, 'traces', artifactName.replace(/\.txt$/u, '.trace'))
  );
}

interface Variant {
  trace?: string | Buffer;
  record?: string;
  overrides?: Manifest;
}

/** A probe qualified by the import recipe in a lot, then what the recipe emits read by the catalogue. */
function viaImporter(group: Group, name: string, variant: Variant = {}) {
  const lotRoot = temporary('contrat-lot-');
  const record = { ...manifest(group, name), ...variant.overrides };
  const artifact = String(record.artifact);
  put(lotRoot, artifact, variant.trace ?? traceBytes(group, path.posix.basename(artifact)));
  if (variant.record !== undefined) put(lotRoot, `${artifact}.recette.json`, variant.record);
  const root = catalogueRoot();
  const candidate = {
    ...record,
    sourceDigest: currentCatalogSourceDigest(root, String(record.featureId)),
  };
  const qualified = qualifyProofCandidate(lotRoot, `LIVRABLES/preuves/${name}`, candidate);
  const written =
    qualified.decision === 'importable' ? writeEmittedProof(lotRoot, qualified, root) : null;
  const catalog = buildCatalog({ root, revision: REVISION });
  const feature = catalog.features.find((item) => item.id === record.featureId)!;
  return { qualified, written, root, catalog, feature };
}

/** A probe manifest placed directly in `docs/preuves/` with a correct `sourceDigest` (the compatibility path). */
function placedDirectly(group: Group, name: string, overrides: Manifest = {}, trace?: string) {
  const root = catalogueRoot();
  const record = { ...manifest(group, name), ...overrides };
  const traceName = path.posix.basename(String(record.artifact));
  put(root, `docs/preuves/traces/${traceName}`, trace ?? traceBytes(group, traceName));
  put(
    root,
    `docs/preuves/${name}`,
    JSON.stringify(
      {
        ...record,
        artifact: `docs/preuves/traces/${traceName}`,
        sourceDigest: currentCatalogSourceDigest(root, String(record.featureId)),
      },
      null,
      2
    )
  );
  const catalog = buildCatalog({ root, revision: REVISION });
  return { catalog, feature: catalog.features.find((item) => item.id === record.featureId)! };
}

/** The report the canonical recipe (`scripts/catalog/recette-isolee.mjs`) writes next to the stdout it records. */
function recipeRecord(stdout: string, overrides: Manifest = {}): string {
  return `${JSON.stringify(
    {
      started: '2026-12-09T06:00:00.000Z',
      command: ['node', 'dist/cli-boot.js', 'session', 'list'],
      dir: '/tmp/parcours',
      service: 'none',
      sandbox: { tool: 'bwrap', network: 'unshared' },
      env: { LANG: 'C.UTF-8' },
      exitCode: 0,
      signal: null,
      error: null,
      stdoutSha256: sha(stdout),
      stdoutBytes: Buffer.byteLength(stdout),
      expected: [],
      missing: [],
      stderrTail: '',
      ...overrides,
    },
    null,
    2
  )}\n`;
}

describe('provenance des sorties, contre-exemples de la revue du 9/12', () => {
  const pty = 'revue λ commande-revue-inexistante "TEMOIN-ECHO-PTY-2017"\n'
    + 'bash: commande-revue-inexistante: command not found\nrevue λ exit\nexit\n';

  function checkBoth(trace: string, effect: string, result = 'passed') {
    const name = '03-pty-lf.json';
    const candidate = {
      result,
      observed: [effect],
      summary: 'Sortie du parcours.',
      artifactSha256: sha(trace),
    };
    const imported = viaImporter('revue', name, { trace, overrides: candidate });
    const direct = placedDirectly('revue', name, candidate, trace);
    expect.soft(imported.qualified.observedResult).toBe('inconnu');
    expect.soft(imported.written).toBeNull();
    expect.soft(direct.feature.states.testedInSituation).toBe('inconnu');
    expect.soft(direct.feature.latestEvidence).toBeNull();
  }

  it('refuse le marqueur que le relevé liste dans expected et missing', () => {
    const effect = 'QA-CONDITION-ABSENTE-8461';
    const trace = recipeRecord('Security audit: passed\n', { expected: [effect], missing: [effect] });
    checkBoth(trace, effect);
  });

  it('refuse la saisie du PTY à LF seul sous stdout sans code de sortie', () => {
    checkBoth(JSON.stringify({ stdout: pty }), 'TEMOIN-ECHO-PTY-2017');
  });

  it('écarte aussi cette saisie si son code de sortie concorde avec le manifeste', () => {
    checkBoth(JSON.stringify({ stdout: pty, exitCode: 127 }), 'TEMOIN-ECHO-PTY-2017', 'failed');
  });

  it('écarte le canal PTY déclaré et garde un flux distinct capturé par tuyau', () => {
    checkBoth(JSON.stringify({ stdout: pty, exitCode: 127, capture: 'pty' }), 'TEMOIN-ECHO-PTY-2017', 'failed');
    checkBoth(JSON.stringify({ output: pty, exitCode: 127, capture: 'pty' }), 'TEMOIN-ECHO-PTY-2017', 'failed');
    const trace = JSON.stringify({ pty, stdout: 'Sortie du sous-processus', exitCode: 0, capture: 'pipe' });
    const reading = readTrace(trace);
    expect(checkEffects(reading, ['TEMOIN-ECHO-PTY-2017', 'Sortie du sous-processus']).missing).toEqual(['TEMOIN-ECHO-PTY-2017']);
  });

  it('ne relit jamais une attente inscrite dans le relevé', () => {
    const effect = 'QA-ATTENTE-8462';
    checkBoth(JSON.stringify({ exitCode: 0, capture: 'pipe', expected: [effect], missing: [], stdout: 'Sortie réelle' }), effect);
    checkBoth(JSON.stringify({ exitCode: 0, missing: [effect], observation: effect }), effect);
  });

  it('refuse le relevé compagnon si sa propre vérification échoue', () => {
    const effect = 'Security audit: passed';
    const stdout = `${effect}\n`;
    const result = viaImporter('revue', '03-pty-lf.json', {
      trace: stdout,
      record: recipeRecord(stdout, { missing: ['Autre effet attendu'] }),
      overrides: { observed: [effect], summary: 'Sortie du parcours.', artifactSha256: sha(stdout) },
    });
    expect(result.qualified.decision).toBe('refuse');
    expect(result.qualified.reasons.join(' ')).toContain('effets attendus manquants');
  });
});

describe('independent probes of the 8/12 review, replayed byte for byte', () => {
  it.each(PROBES)(
    '%s never yields « vrai » nor publishes its free summary, imported or placed directly',
    (name) => {
      const summary = String(manifest('revue', name).summary);
      const imported = viaImporter('revue', name);
      expect(imported.qualified.decision, imported.qualified.reasons.join(' ')).not.toBe(
        'importable'
      );
      expect(imported.feature.states.testedInSituation).toBe('inconnu');
      const direct = placedDirectly('revue', name);
      expect(direct.feature.states.testedInSituation).toBe('inconnu');
      for (const catalog of [imported.catalog, direct.catalog]) {
        expect(JSON.stringify(catalog)).not.toContain(summary);
        expect(renderCatalogMarkdown(catalog)).not.toContain(summary);
      }
    }
  );
});

describe('B2: the exit code and the verdict of the attested path agree', () => {
  it('a top-level passed verdict with exit code 1 is contradicted (probe 01)', () => {
    const { qualified } = viaImporter('revue', '01-code-non-nul.json');
    expect(qualified.reasons).toContain(
      'Résultat contredit par la trace : à garder inconnu (la trace déclare « passed » avec le code de sortie 1).'
    );
    const direct = placedDirectly('revue', '01-code-non-nul.json');
    expect(direct.catalog.warnings).toContain(
      'Preuve ignorée (docs/preuves/01-code-non-nul.json) : résultat contredit par la trace, à garder inconnu.'
    );
  });

  it('a summary saying the scenario did not run keeps a success unknown, whatever code the trace carries (probe 02)', () => {
    const { qualified } = viaImporter('revue', '02-prevol-contradiction.json');
    expect(qualified.reasons.join(' ')).toMatch(
      /^Cas non tenté rangé passed : à garder inconnu \(le résumé dit « scénario n’a pas pu être exécut/u
    );
    const exitZero =
      '{\n  "result": "passed",\n  "exitCode": 0,\n  "stdout": "Prévol : dépendance absente"\n}\n';
    const variant = viaImporter('revue', '02-prevol-contradiction.json', {
      trace: exitZero,
      overrides: { artifactSha256: sha(exitZero) },
    });
    expect(variant.qualified.decision).toBe('refuse');
    expect(variant.feature.states.testedInSituation).toBe('inconnu');
  });

  it('a status written in an entry of role user attests nothing (probe 07 and its variant without the sentence)', () => {
    expect(viaImporter('revue', '07-attestation-entree.json').qualified.decision).toBe('refuse');
    const variant = viaImporter('revue', '07-attestation-entree.json', {
      overrides: { summary: 'Le profil affiche « aucun profil ».' },
    });
    expect(variant.qualified.reasons).toContain(
      'Résultat du parcours non établi par la trace : à garder inconnu (la trace porte un statut dans une entrée de rôle « user »).'
    );
    expect(variant.feature.states.testedInSituation).toBe('inconnu');
    const direct = placedDirectly('revue', '07-attestation-entree.json', {
      summary: 'Le profil affiche « aucun profil ».',
    });
    expect(direct.feature.states.testedInSituation).toBe('inconnu');
    expect(direct.catalog.warnings).toContain(
      'Preuve ignorée (docs/preuves/07-attestation-entree.json) : résultat du parcours non établi par la trace, à garder inconnu.'
    );
  });

  it('a failed verdict with exit code 0 is contradicted, even when the summary would lift the preflight guard', () => {
    const trace = traceBytes('temoin', '02-echec-annexe-explicite.txt')
      .toString('utf8')
      .replace('"exitCode":17', '"exitCode":0');
    expect(trace).toContain('"exitCode":0');
    const variant = viaImporter('temoin', '02-echec-annexe-explicite.json', {
      trace,
      overrides: { artifactSha256: sha(trace) },
    });
    expect(variant.qualified.decision).toBe('refuse');
    expect(variant.qualified.reasons.join(' ')).toMatch(
      /« failed » avec le code de sortie 0|le résumé d’échec dit/u
    );
    expect(variant.feature.states.testedInSituation).toBe('inconnu');
  });

  it('an exit code found only in a nested check does not establish the result of the path (witness 08)', () => {
    const imported = viaImporter('temoin', '08-annexe-17-sans-verdict.json');
    expect(imported.qualified.reasons).toContain(
      'Résultat du parcours non établi par la trace : à garder inconnu ' +
        '(la trace ne porte un verdict ou un code de sortie que dans une étape imbriquée).'
    );
    expect(imported.feature.states.testedInSituation).toBe('inconnu');
    expect(
      placedDirectly('temoin', '08-annexe-17-sans-verdict.json').feature.states.testedInSituation
    ).toBe('inconnu');
  });

  it.each(['02-echec-annexe-explicite.json', '10-echec-champs-inverses.json'])(
    'an attested failure stays « faux » with its canonical wording only (witness %s)',
    (name) => {
      const imported = viaImporter('temoin', name);
      expect(imported.qualified.decision, imported.qualified.reasons.join(' ')).toBe('importable');
      expect(imported.feature.states.testedInSituation).toBe('faux');
      const direct = placedDirectly('temoin', name);
      expect(direct.feature.states.testedInSituation).toBe('faux');
      for (const { feature } of [imported, direct]) {
        expect(feature.latestEvidence?.summary).toMatch(
          /^Effet relu dans la trace : « (REVUE|TEMOIN)-ECHEC-17 »\.$/u
        );
        expect(feature.reasons.join(' ')).not.toMatch(/binaire officiel/u);
      }
    }
  );

  it.each([
    [
      'a top-level exit code 1 under a passed manifest',
      '{"exitCode":1,"stdout":"EFFET-CODE-841"}',
      'passed',
      'contredit',
      'la trace porte le code de sortie 1 au premier niveau, le manifeste « passed »',
    ],
    [
      'a top-level exit code 0 under a failed manifest',
      '{"exitCode":0,"stdout":"EFFET-CODE-841"}',
      'failed',
      'contredit',
      'la trace porte le code de sortie 0 au premier niveau, le manifeste « failed »',
    ],
    [
      'an exit code written as a string',
      '{"result":"passed","exitCode":"0","stdout":"EFFET-CODE-841"}',
      'passed',
      'non-établi',
      'la trace porte un code de sortie illisible (« exitCode » n’est pas un entier)',
    ],
    [
      'a status in an entry of role User',
      '{"role":"User","result":"passed","exit_code":0}\n{"stdout":"EFFET-CODE-841"}',
      'passed',
      'non-établi',
      'la trace porte un statut dans une entrée de rôle « User »',
    ],
    [
      'a verdict found only in a nested step',
      '{"steps":[{"result":"passed"}],"result":{"content":"EFFET-CODE-841"}}',
      'passed',
      'non-établi',
      'la trace ne porte un verdict ou un code de sortie que dans une étape imbriquée',
    ],
  ])('%s does not keep the declared result', (_label, trace, result, kind, reason) => {
    expect(pathResultProblem('Sortie « EFFET-CODE-841 ».', result, trace)).toEqual({
      kind,
      reason,
    });
  });

  it.each([
    [
      'a top-level exit code 0 under a passed manifest',
      '{"exitCode":0,"stdout":"EFFET-CODE-841"}',
      'passed',
    ],
    [
      'a top-level failed verdict with exit code 3',
      '{"result":"failed","exitCode":3,"stderr":"EFFET-CODE-841"}',
      'failed',
    ],
    [
      'a top-level verdict that governs its nested steps',
      '{"result":"passed","exitCode":0,"steps":[{"result":"failed","exitCode":3}]}',
      'passed',
    ],
    ['a structured result with no process report', '{"result":{"content":"EFFET-CODE-841"}}', 'passed'],
  ])('%s keeps the declared result', (_label, trace, result) => {
    expect(pathResultProblem('Sortie « EFFET-CODE-841 ».', result, trace)).toBeNull();
  });
});

describe('B4: an effect is read only in an output whose origin the trace states', () => {
  it('a PTY capture with bare line feeds and an unusual prompt is raw text, not an output (probe 03)', () => {
    const { qualified } = viaImporter('revue', '03-pty-lf.json');
    expect(qualified.decision).toBe('refuse');
    expect(qualified.reasons.join(' ')).toMatch(
      /effet promis présent seulement dans du texte que la lecture ne rattache à aucune sortie : « REVUE-ATTENDUE-LF-841 »/u
    );
    const reading = readTrace(traceBytes('revue', '03-pty-lf.txt').toString('utf8'));
    expect(checkEffects(reading, ['REVUE-ATTENDUE-LF-841']).missing).toEqual([
      'REVUE-ATTENDUE-LF-841',
    ]);
  });

  it('a request serialized past four levels is not read as an output (probe 05)', () => {
    const original = JSON.parse(traceBytes('revue', '05-entree-serialisee.txt').toString('utf8')) as { stdout: string; error: string };
    const reading = readTrace(JSON.stringify({ capture: 'pipe', exitCode: 1, stdout: original.stdout, stderr: original.error }));
    expect(checkEffects(reading, ['PROPOSITION-SEULE-841']).missing).toEqual([
      'PROPOSITION-SEULE-841',
    ]);
    expect(checkEffects(reading, ['Aucune réponse du fournisseur']).missing).toEqual([]);
    expect(viaImporter('revue', '05-entree-serialisee.json').qualified.decision).toBe('refuse');
  });

  it('an output serialized four times is read, five times is not', () => {
    const nest = (levels: number, text: string): string => {
      let value = text;
      for (let level = 1; level < levels; level++) value = JSON.stringify({ content: value });
      return JSON.stringify({ capture: 'pipe', exitCode: 0, stdout: value });
    };
    expect(
      checkEffects(readTrace(nest(4, 'EFFET-PROFOND-841')), ['EFFET-PROFOND-841']).missing
    ).toEqual([]);
    expect(
      checkEffects(readTrace(nest(5, 'EFFET-PROFOND-841')), ['EFFET-PROFOND-841']).missing
    ).toEqual(['EFFET-PROFOND-841']);
  });

  it('a text trace becomes an output once the report of the recipe vouches for its bytes', () => {
    const stdout = traceBytes('revue', '04-resume-sans-relecture.txt').toString('utf8');
    const imported = viaImporter('revue', '04-resume-sans-relecture.json', {
      record: recipeRecord(stdout),
    });
    expect(imported.qualified.decision, imported.qualified.reasons.join(' ')).toBe('importable');
    expect(imported.written?.trace).toMatch(/\.json$/u);
    const emitted = JSON.parse(
      readFileSync(path.join(imported.root, imported.written!.trace), 'utf8')
    ) as Record<string, unknown>;
    expect(Object.keys(emitted)).toEqual([
      'command',
      'exitCode',
      'signal',
      'stdoutSha256',
      'capture',
      'stdout',
      'stderrTail',
    ]);
    expect(emitted).toMatchObject({ exitCode: 0, signal: null, stdoutSha256: sha(stdout), stdout });
    expect((imported.qualified.manifest?.importedFrom as Record<string, unknown>).recette).toBe(
      'LIVRABLES/traces/04-resume-sans-relecture.txt.recette.json'
    );
    expect(imported.feature.states.testedInSituation).toBe('vrai');
    expect(imported.feature.latestEvidence?.summary).toBe(
      'Effet relu dans la trace : « sessions lues : 1 ».'
    );
    expect(JSON.stringify(imported.catalog)).not.toMatch(/suppression de trois sessions/u);
  });

  it.each([
    [
      'another digest',
      { stdoutSha256: 'f'.repeat(64) },
      /relevé de la recette inutilisable : empreinte de la sortie différente/u,
    ],
    [
      'a signal',
      { exitCode: null, signal: 'SIGKILL' },
      /relevé de la recette inutilisable : commande arrêtée par un signal ou sans code de sortie/u,
    ],
    [
      'a launch error',
      { error: 'spawn ENOENT' },
      /relevé de la recette inutilisable : commande non lancée/u,
    ],
  ])('a recipe report with %s is refused', (_label, overrides, reason) => {
    const stdout = traceBytes('revue', '04-resume-sans-relecture.txt').toString('utf8');
    const imported = viaImporter('revue', '04-resume-sans-relecture.json', {
      record: recipeRecord(stdout, overrides),
    });
    expect(imported.qualified.decision).toBe('refuse');
    expect(imported.qualified.reasons.join(' ')).toMatch(reason);
  });

  it('the real report of a failing command attests its failure and contradicts a success', () => {
    const record = readFileSync(
      path.join(FIXTURES, 'revue', 'commande-en-echec.recette.json'),
      'utf8'
    );
    const failed = viaImporter('revue', '01-code-non-nul.json', {
      trace: '',
      record,
      overrides: { result: 'failed', artifactSha256: sha('') },
    });
    expect(failed.qualified.decision, failed.qualified.reasons.join(' ')).toBe('importable');
    expect(failed.feature.states.testedInSituation).toBe('faux');
    expect(failed.feature.reasons).toContain(
      'Échec observé : Effet relu dans la trace : « option-qa-invalide-841 ».'
    );
    const passed = viaImporter('revue', '01-code-non-nul.json', {
      trace: '',
      record,
      overrides: { artifactSha256: sha('') },
    });
    expect(passed.qualified.reasons).toContain(
      'Résultat contredit par la trace : à garder inconnu (la trace porte le code de sortie 1 au premier niveau, le manifeste « passed »).'
    );
    expect(passed.feature.states.testedInSituation).toBe('inconnu');
  });
});

describe('B5: a manifest placed directly needs a checked digest and a re-read effect', () => {
  it('a new manifest without trace digest shows no state and none of its free summary (probe 04)', () => {
    const direct = placedDirectly('revue', '04-resume-sans-relecture.json');
    expect(direct.feature.states.testedInSituation).toBe('inconnu');
    expect(direct.feature.latestEvidence).toBeNull();
    expect(direct.feature.reasons).toContain(UNVERIFIED_PROOF_REASON);
    expect(direct.catalog.warnings).toContain(
      'Preuve non vérifiée (docs/preuves/04-resume-sans-relecture.json) : ' +
        'sans empreinte d’artefact, à requalifier par l’importeur.'
    );
    expect(JSON.stringify(direct.catalog)).not.toMatch(/suppression de trois sessions/u);
  });

  it('a manifest with a digest but no effect to read again shows no state', () => {
    const trace = traceBytes('temoin', '10-echec-champs-inverses.txt');
    const direct = placedDirectly('temoin', '10-echec-champs-inverses.json', {
      summary: 'Le parcours a échoué comme prévu.',
      observed: undefined,
      artifactSha256: sha(trace),
    });
    expect(direct.feature.states.testedInSituation).toBe('inconnu');
    expect(direct.catalog.warnings).toContain(
      'Preuve non vérifiée (docs/preuves/10-echec-champs-inverses.json) : ' +
        'aucun effet à relire, à requalifier par l’importeur.'
    );
    expect(JSON.stringify(direct.catalog)).not.toMatch(/échoué comme prévu/u);
  });
});
