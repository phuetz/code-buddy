import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCatalog, currentCatalogSourceDigest, renderCatalogMarkdown, STALE_PROOF_REASON } from '../../src/catalog/status.js';
import { checkoutRevision, installedPackageVersion, registerCatalogCommands } from '../../src/commands/cli/catalog-command.js';

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const REVISION = 'a'.repeat(40);
const OLD_REVISION = 'b'.repeat(40);
const roots: string[] = [];

function put(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function fixture(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'catalog-status-'));
  roots.push(root);
  put(root, 'package.json', JSON.stringify({ name: '@phuetz/code-buddy', version: '2.3.0' }));
  put(root, 'src/catalog/feature.ts', 'export const feature = true;');
  put(root, 'src/index.ts', "addLazyCommandGroup(program, 'feature', 'description', async () => { registerFeatureCommands(program); });");
  put(root, 'src/commands/feature.ts', "export function registerFeatureCommands(program) { program.command('feature').command('status'); }");
  put(root, 'docs/catalog/inventory.json', JSON.stringify({
    schemaVersion: 1,
    features: [{
      id: 'feature', title: 'Feature',
      codePaths: ['src/catalog/feature.ts'],
      entrypoint: { kind: 'cli', checks: [
        { file: 'src/index.ts', contains: "addLazyCommandGroup(program, 'feature'" },
        { file: 'src/index.ts', contains: 'registerFeatureCommands(program)' },
        { file: 'src/commands/feature.ts', contains: ".command('status')" },
      ] },
      introducedIn: '2.3.0',
    }],
  }));
  return root;
}

function sha(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** A tool's structured result. */
function labeled(text: string): string {
  return `${JSON.stringify({ result: { content: text } })}\n`;
}

const PASS_LINE = 'PASS: feature status reaches the command';
const PROOF_TRACE = labeled(`${PASS_LINE}\n`);

/** A verified proof: the digest binds it to its trace and its excerpt is read again in an output. */
function proof(root: string, revision = REVISION, result = 'passed', date = '2026-09-26T12:00:00Z'): void {
  put(root, 'docs/preuves/trace.log', PROOF_TRACE);
  put(root, 'docs/preuves/feature.json', JSON.stringify({
    schemaVersion: 1, featureId: 'feature', kind: 'integration',
    result, date, revision, artifact: 'docs/preuves/trace.log',
    artifactSha256: sha(PROOF_TRACE), observed: [PASS_LINE],
    summary: 'Real command output checked',
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('catalog states and evidence', () => {
  it('checks all curated user-facing domains without promoting static wiring to a live run', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const inventory = JSON.parse(readFileSync(path.join(root, 'docs/catalog/inventory.json'), 'utf8')) as {
      features: Array<{ id: string; domain: string; benefit: { en: string; fr: string }; verificationLimit?: string }>;
    };
    expect(inventory.features).toHaveLength(91);
    expect(new Set(inventory.features.map((feature) => feature.id)).size).toBe(91);
    expect(new Set(inventory.features.map((feature) => feature.domain))).toEqual(new Set([
      'agent-tools', 'providers', 'context-memory', 'fleet', 'server-api', 'cowork',
      'dgm', 'sensory', 'media', 'security', 'cli',
    ]));
    const catalog = buildCatalog({ root, revision: REVISION });
    for (const definition of inventory.features) {
      const feature = catalog.features.find((item) => item.id === definition.id);
      expect(feature, definition.id).toBeDefined();
      expect(feature?.domain, definition.id).toBe(definition.domain);
      expect(feature?.benefit, definition.id).toEqual(definition.benefit);
      expect(definition.benefit.en.trim().length, definition.id).toBeGreaterThan(12);
      expect(definition.benefit.fr.trim().length, definition.id).toBeGreaterThan(12);
      expect(feature?.states.coded, definition.id).toBe('vrai');
      expect(feature?.states.wired, definition.id).toBe('vrai');
      expect(feature?.states.deployed, definition.id).toBe('inconnu');
      if (feature?.states.testedInSituation !== 'vrai') {
        // A merge can age a genuine execution trace without changing the inventory's
        // editorial limit. Require a visible reason, never a fabricated current proof.
        const staleProof = feature?.states.testedInSituation === 'inconnu'
          && feature.latestEvidence !== null
          && feature.reasons.includes(STALE_PROOF_REASON);
        expect(Boolean(definition.verificationLimit) || staleProof, definition.id).toBe(true);
        if (definition.verificationLimit) {
          expect(feature?.reasons, definition.id).toContain(definition.verificationLimit);
        }
      }
    }
    // Public checkouts do not carry private historical execution traces.
    // Exercise evidence binding with a synthetic, explicitly local fixture.
    const replayRoot = fixture();
    proof(replayRoot);
    const proofPath = path.join(replayRoot, 'docs/preuves/feature.json');
    const record = JSON.parse(readFileSync(proofPath, 'utf8'));
    record.sourceDigest = currentCatalogSourceDigest(replayRoot, 'feature');
    writeFileSync(proofPath, JSON.stringify(record));
    const replay = buildCatalog({ root: replayRoot, revision: REVISION }).features[0]!;
    expect(replay.latestEvidence?.artifact).toBe('docs/preuves/trace.log');
    expect(replay.latestEvidence?.result).toBe('passed');
    expect(replay.states.testedInSituation).toBe('vrai');
    put(replayRoot, 'src/catalog/feature.ts', 'export const feature = false;');
    const stale = buildCatalog({ root: replayRoot, revision: OLD_REVISION }).features[0]!;
    expect(stale.states.testedInSituation).toBe('inconnu');
    expect(stale.reasons).toContain(STALE_PROOF_REASON);
  });

  it('finds each declared entrypoint in the real source inventory', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features.slice(0, 5).map((feature) => feature.id)).toEqual([
      'catalog-status', 'resource-catalog-tool', 'http-health', 'telegram-channel', 'fleet-cli',
    ]);
    for (const feature of catalog.features.slice(0, 5)) {
      expect(feature.states.coded, feature.id).toBe('vrai');
      expect(feature.states.wired, feature.id).toBe('vrai');
      expect(feature.states.deployed, feature.id).toBe('inconnu');
    }
  });

  it('discovers other CLI and tool names without claiming their unverified code or wiring', () => {
    const root = fixture();
    put(root, 'src/index.ts', readFileSync(path.join(root, 'src/index.ts'), 'utf8')
      + "\naddLazyCommandGroup(program, 'other', 'description', async () => {});\n");
    put(root, 'src/tools/metadata.ts', "export const TOOL_METADATA = [{ name: 'sample_tool', description: 'Example' }];");
    const catalog = buildCatalog({ root, revision: REVISION });
    const cli = catalog.features.find((item) => item.id === 'cli:other')!;
    const tool = catalog.features.find((item) => item.id === 'tool:sample_tool')!;
    expect(cli).toBeDefined();
    expect(tool).toBeDefined();
    expect(cli.states).toEqual({ coded: 'inconnu', wired: 'vrai', testedInSituation: 'inconnu', deployed: 'inconnu' });
    expect(tool.states).toEqual({ coded: 'inconnu', wired: 'inconnu', testedInSituation: 'inconnu', deployed: 'inconnu' });
  });

  it('requires source, each wiring hop, a current passing trace and an installed version', () => {
    const root = fixture();
    proof(root);
    const feature = buildCatalog({ root, revision: REVISION, installed: { confirmed: true, version: '2.3.0' } }).features[0]!;
    expect(feature.states).toEqual({ coded: 'vrai', wired: 'vrai', testedInSituation: 'vrai', deployed: 'vrai' });
    expect(feature.lastProof).toMatchObject({ date: '2026-09-26T12:00:00Z', revision: REVISION, artifact: 'docs/preuves/trace.log' });
  });

  it('reads the CLI source only once for wiring and discovery', () => {
    const root = fixture();
    const file = realpathSync(path.join(root, 'src/index.ts'));
    appendFileSync(file, "\nprogram.command('additional');");
    const read = vi.mocked(readFileSync).mockClear();
    const catalog = buildCatalog({ root });
    expect(catalog.features[0]!.states.wired).toBe('vrai');
    expect(catalog.features.some(feature => feature.id === 'cli:additional')).toBe(true);
    expect(read.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
  });

  it('does not mistake a commented or missing wiring hop for a reachable feature', () => {
    const root = fixture();
    put(root, 'src/index.ts', "// addLazyCommandGroup(program, 'feature'\nregisterFeatureCommands(program);");
    const feature = buildCatalog({ root, revision: REVISION }).features[0]!;
    expect(feature.states.coded).toBe('vrai');
    expect(feature.states.wired).toBe('faux');
    expect(feature.states.testedInSituation).toBe('inconnu');
    expect(feature.states.deployed).toBe('inconnu');
  });

  it('does not mistake a quoted example for an executable wiring hop', () => {
    const root = fixture();
    put(root, 'src/index.ts', "const example = \"addLazyCommandGroup(program, 'feature'\"; registerFeatureCommands(program);");
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.wired).toBe('faux');
  });

  it('finds real wiring after an apostrophe in a regex and a division', () => {
    const root = fixture();
    put(root, 'src/commands/feature.ts', [
      "const diagnostic = /^bwrap: Can't [a/b]+\\/file/i;",
      "const ratio = total / count; program.command('status');",
    ].join('\n'));
    expect(buildCatalog({ root }).features[0]!.states.wired).toBe('vrai');
  });

  it.each([
    "const pattern = /program.command('status')/;",
    "const example = `outer ${`program.command('status')`}`;",
  ])('does not count literal text as wiring in %s', source => {
    const root = fixture();
    put(root, 'src/commands/feature.ts', source);
    expect(buildCatalog({ root }).features[0]!.states.wired).toBe('faux');
  });

  it.each([
    ['tsx', '<div>\n    <FeaturePanel />\n</div>', '<div><FeaturePanel /></div>', 'vrai'],
    ['jsx', '<div>  <FeaturePanel /> </div>', '<div><FeaturePanel /></div>', 'faux'],
    ['tsx', '<p>\n  Titre\n</p>', '<p>Titre</p>', 'vrai'],
    ['jsx', '<p>  Un\t mot  \r\n\r\n  puis\r la fin </p>', '<p>  Un  mot puis la fin </p>', 'vrai'],
    ['tsx', '<span><A /> <B /></span>', '<span><A /><B /></span>', 'faux'],
    ['jsx', '<section>\u00a0</section>', '<section></section>', 'faux'],
    ['tsx', "<p>program.command('status')</p>", ".command('status')", 'faux'],
    ['jsx', "<><p>L'état</p><FeaturePanel /></>", '<FeaturePanel />', 'vrai'],
    ['tsx', '<><p>https://example.test</p><FeaturePanel /></>', '<FeaturePanel />', 'vrai'],
    ['jsx', '<><p>/*</p><FeaturePanel /></>', '<FeaturePanel />', 'vrai'],
    ['tsx', '<><Comp label="a\nb" /><FeaturePanel /></>', '<FeaturePanel />', 'vrai'],
    ['tsx', "<p>{program?.command('status')}</p>", ".command('status')", 'vrai'],
    ['ts', "function f(): Promise<Array<T>> { return program?.command('status') }", ['Array<T>', ".command('status')"], 'vrai'],
    ['ts', 'const f = x => x === 3.14', '> x === 3.', 'vrai'],
    ['ts', "const s = `x ${program.command('status')} y`", ".command('status')", 'vrai'],
    ['ts', 'const s = `a ${ x } b ${y}`', '`a ${x} b ${ y }`', 'vrai'],
    ['ts', 'const x = a / b / c;', '/ b / c', 'vrai'],
    ['js', 'if (ok) /foo/g.test(s)', '(ok) /foo/g.test(s)', 'vrai'],
    ['ts', "const s = `x ${program.command('status')} unfinished", ".command('status')", 'vrai'],
  ] as const)('checks %s wiring in %s for %s', (extension, source, contains, expected) => {
    const root = fixture();
    const file = 'src/example.' + (extension === 'js' ? 'ts' : extension);
    put(root, extension === 'js' ? 'dist/example.js' : file, source);
    put(root, 'docs/catalog/inventory.json', JSON.stringify({
      schemaVersion: 1, features: [{ id: 'feature', title: 'Feature',
        entrypoint: { kind: 'cli', checks: [contains].flat().map(fragment => ({ file, contains: fragment })) } }],
    }));
    expect(buildCatalog({ root }).features[0]!.states.wired).toBe(expected);
  });

  it('marks declared code absent from the artifact as false', () => {
    const root = fixture();
    rmSync(path.join(root, 'src/catalog/feature.ts'));
    const feature = buildCatalog({ root, revision: REVISION, installed: { confirmed: true, version: '2.3.0' } }).features[0]!;
    expect(feature.states.coded).toBe('faux');
    expect(feature.states.deployed).toBe('faux');
  });

  it('keeps stale evidence visible without claiming the current revision was tested', () => {
    const root = fixture();
    proof(root, OLD_REVISION);
    const feature = buildCatalog({ root, revision: REVISION }).features[0]!;
    expect(feature.states.testedInSituation).toBe('inconnu');
    expect(feature.lastProof?.revision).toBe(OLD_REVISION);
  });

  it('keeps legacy whole-inventory proof digests valid while their sources match', () => {
    const root = fixture();
    proof(root, OLD_REVISION);
    const digest = createHash('sha256');
    for (const relative of [
      'docs/catalog/inventory.json', 'src/catalog/feature.ts',
      'src/commands/feature.ts', 'src/index.ts',
    ].sort()) {
      digest.update(relative).update('\0').update(readFileSync(path.join(root, relative))).update('\0');
    }
    const recordPath = path.join(root, 'docs/preuves/feature.json');
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    record.sourceDigest = digest.digest('hex');
    writeFileSync(recordPath, JSON.stringify(record));
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('vrai');
    put(root, 'src/catalog/feature.ts', 'export const feature = false;');
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('inconnu');
  });

  it('keeps a feature-scoped proof across unrelated inventory edits, but not source or wiring edits', () => {
    const root = fixture();
    proof(root, OLD_REVISION);
    const recordPath = path.join(root, 'docs/preuves/feature.json');
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    record.sourceDigest = currentCatalogSourceDigest(root, 'feature');
    expect(record.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(recordPath, JSON.stringify(record));

    const inventoryPath = path.join(root, 'docs/catalog/inventory.json');
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
    inventory.features[0].title = 'Renamed feature';
    inventory.features.push({ id: 'other-feature', title: 'Other feature' });
    writeFileSync(inventoryPath, JSON.stringify(inventory));
    expect(currentCatalogSourceDigest(root, 'feature')).toBe(record.sourceDigest);
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('vrai');

    inventory.features[0].entrypoint.checks[1].contains = "addLazyCommandGroup(program, 'feature'";
    writeFileSync(inventoryPath, JSON.stringify(inventory));
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.wired).toBe('vrai');
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('inconnu');

    inventory.features[0].entrypoint.checks[1].contains = 'registerFeatureCommands(program)';
    writeFileSync(inventoryPath, JSON.stringify(inventory));
    put(root, 'src/catalog/feature.ts', 'export const feature = false;');
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('inconnu');
  });

  it('treats a current failing run as false and rejects an artifact escaping the root', () => {
    const root = fixture();
    proof(root, REVISION, 'failed');
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('faux');
    // Digest and excerpt of a real trace: only the path escaping the root refuses it.
    put(root, 'docs/preuves/feature.json', JSON.stringify({
      schemaVersion: 1, featureId: 'feature', kind: 'integration', result: 'passed',
      date: '2026-09-26T12:00:00Z', revision: REVISION, artifact: '../outside.log',
      artifactSha256: sha(PROOF_TRACE), observed: [PASS_LINE], summary: 'Forged passing trace',
    }));
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/feature.json) : schéma, date, révision ou trace invalide.']);
  });

  it('retains the last passing proof when a newer current run failed', () => {
    const root = fixture();
    proof(root, REVISION);
    const failure = labeled('FAIL: feature status\n');
    put(root, 'docs/preuves/failure.log', failure);
    put(root, 'docs/preuves/failure.json', JSON.stringify({
      schemaVersion: 1, featureId: 'feature', kind: 'integration', result: 'failed',
      date: '2026-09-26T13:00:00Z', revision: REVISION,
      artifact: 'docs/preuves/failure.log', artifactSha256: sha(failure), observed: ['FAIL: feature status'], summary: 'Later failing run',
    }));
    const feature = buildCatalog({ root, revision: REVISION }).features[0]!;
    expect(feature.states.testedInSituation).toBe('faux');
    expect(feature.lastProof?.artifact).toBe('docs/preuves/trace.log');
    expect(feature.latestEvidence?.artifact).toBe('docs/preuves/failure.log');
  });

  it('accepts a dated execution proof declared in the inventory', () => {
    const root = fixture();
    const trace = labeled('PASS: feature\n');
    put(root, 'tests/integration/feature.log', trace);
    const inventoryPath = path.join(root, 'docs/catalog/inventory.json');
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
    inventory.features[0].proofs = [{
      kind: 'integration', result: 'passed', date: '2026-09-26T12:00:00Z',
      revision: REVISION, artifact: 'tests/integration/feature.log', artifactSha256: sha(trace), observed: ['PASS: feature'],
      summary: 'Integration run',
    }];
    writeFileSync(inventoryPath, JSON.stringify(inventory));
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('vrai');
  });

  it('rejects an empty trace or an unrelated file presented as a passing proof', () => {
    const root = fixture();
    proof(root);
    put(root, 'docs/preuves/trace.log', '');
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.testedInSituation).toBe('inconnu');
    // Digest of the unrelated file itself: only its place and its content refuse it.
    put(root, 'docs/preuves/feature.json', JSON.stringify({
      schemaVersion: 1, featureId: 'feature', kind: 'integration', result: 'passed',
      date: '2026-09-26T12:00:00Z', revision: REVISION,
      artifact: 'package.json', artifactSha256: sha(readFileSync(path.join(root, 'package.json'), 'utf8')),
      observed: [PASS_LINE], summary: 'Unrelated file',
    }));
    const catalog = buildCatalog({ root, revision: REVISION });
    expect(catalog.features[0]!.states.testedInSituation).toBe('inconnu');
    expect(catalog.warnings).toEqual(['Preuve ignorée (docs/preuves/feature.json) : schéma, date, révision ou trace invalide.']);
  });

  it('does not claim deployment without installation evidence, and rejects an older installed version', () => {
    const root = fixture();
    expect(buildCatalog({ root, revision: REVISION }).features[0]!.states.deployed).toBe('inconnu');
    expect(buildCatalog({ root, revision: REVISION, installed: { confirmed: true, version: '2.2.0' } }).features[0]!.states.deployed).toBe('faux');
  });

  it('confirms deployment from code in the installed artifact when introduction version is unspecified', () => {
    const root = fixture();
    const inventoryPath = path.join(root, 'docs/catalog/inventory.json');
    const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
    delete inventory.features[0].introducedIn;
    writeFileSync(inventoryPath, JSON.stringify(inventory));
    expect(buildCatalog({ root, revision: REVISION, installed: { confirmed: true, version: '2.3.0' } }).features[0]!.states.deployed).toBe('vrai');
  });

  it('renders Markdown and makes buddy catalog status --json use the same data', async () => {
    const root = fixture();
    proof(root);
    const catalog = buildCatalog({ root, revision: REVISION });
    const markdown = renderCatalogMarkdown(catalog);
    expect(markdown).toContain('CODÉE');
    expect(markdown).toContain('TESTÉE EN SITUATION');
    expect(markdown).toContain('docs/preuves/trace.log');

    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command();
    program.exitOverride();
    registerCatalogCommands(program, { root, revision: REVISION });
    await program.parseAsync(['node', 'buddy', 'catalog', 'status', '--json']);
    const parsed = JSON.parse(output.mock.calls.map((call) => call.join(' ')).join('\n'));
    expect(parsed.features[0].states).toEqual(catalog.features[0]!.states);

    output.mockClear();
    const defaultProgram = new Command();
    defaultProgram.exitOverride();
    registerCatalogCommands(defaultProgram, { root, revision: REVISION });
    await defaultProgram.parseAsync(['node', 'buddy', 'catalog']);
    expect(output.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('CODÉE');
  });
});

describe('installed package detection', () => {
  function installedPackage(): string {
    const base = mkdtempSync(path.join(tmpdir(), 'catalog-installed-'));
    roots.push(base);
    const root = path.join(base, 'node_modules', '@phuetz', 'code-buddy');
    put(root, 'package.json', JSON.stringify({ name: '@phuetz/code-buddy', version: '2.4.0' }));
    put(root, 'dist/cli-boot.js', "await import('./index.js');");
    put(root, 'dist/index.js', 'export {};');
    put(root, 'dist/other.js', 'export {};');
    return root;
  }

  it('confirms the installed version from the declared bin and from the program module a launcher executes', () => {
    const root = installedPackage();
    expect(installedPackageVersion(root, path.join(root, 'dist', 'cli-boot.js'))).toBe('2.4.0');
    expect(installedPackageVersion(root, path.join(root, 'dist', 'index.js'))).toBe('2.4.0');
  });

  it('confirms the version when the package root is reached through a symbolic link (macOS tmpdir)', () => {
    const root = installedPackage();
    const linkBase = mkdtempSync(path.join(tmpdir(), 'catalog-link-'));
    roots.push(linkBase);
    const base = path.resolve(root, '..', '..', '..');
    const link = path.join(linkBase, 'via-link');
    symlinkSync(base, link, process.platform === 'win32' ? 'junction' : 'dir');
    const linkedRoot = path.join(link, 'node_modules', '@phuetz', 'code-buddy');
    expect(installedPackageVersion(linkedRoot, path.join(linkedRoot, 'dist', 'index.js'))).toBe('2.4.0');
    expect(installedPackageVersion(linkedRoot, path.join(root, 'dist', 'cli-boot.js'))).toBe('2.4.0');
    expect(installedPackageVersion(linkedRoot, path.join(linkedRoot, 'dist', 'other.js'))).toBeNull();
  });

  it('does not confirm another module, a checkout or another package', () => {
    const root = installedPackage();
    expect(installedPackageVersion(root, path.join(root, 'dist', 'other.js'))).toBeNull();
    const checkout = fixture();
    put(checkout, 'dist/index.js', 'export {};');
    expect(installedPackageVersion(checkout, path.join(checkout, 'dist', 'index.js'))).toBeNull();
    put(root, 'package.json', JSON.stringify({ name: 'other', version: '2.4.0' }));
    expect(installedPackageVersion(root, path.join(root, 'dist', 'index.js'))).toBeNull();
  });
});

describe('source revision detection', () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgSign=false', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  }

  it('reads HEAD of the checkout whose top level is the catalogue root', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'catalog-revision-'));
    roots.push(root);
    git(root, 'init', '-q');
    put(root, 'package.json', '{}');
    git(root, 'add', 'package.json');
    git(root, 'commit', '-q', '-m', 'init');
    expect(checkoutRevision(root)).toBe(git(root, 'rev-parse', 'HEAD'));
  });

  it('reads the revision independently of the spelling of the checkout path', () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'catalog alias '));
    roots.push(parent);
    const root = path.join(parent, process.platform === 'win32' ? 'checkout with spaces' : 'checkout\nwith spaces');
    mkdirSync(root);
    git(root, 'init', '-q');
    git(root, 'commit', '--allow-empty', '-q', '-m', 'init');
    const alias = path.join(parent, 'alias');
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(checkoutRevision(alias)).toBe(git(root, 'rev-parse', 'HEAD'));
  });

  it('does not borrow the revision of a repository that contains an installed package', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'catalog-project-'));
    roots.push(project);
    git(project, 'init', '-q');
    put(project, 'README.md', 'project');
    git(project, 'add', 'README.md');
    git(project, 'commit', '-q', '-m', 'project');
    const installed = path.join(project, 'node_modules', '@phuetz', 'code-buddy');
    put(installed, 'package.json', JSON.stringify({ name: '@phuetz/code-buddy', version: '2.4.0' }));
    expect(checkoutRevision(installed)).toBeNull();
  });
});
