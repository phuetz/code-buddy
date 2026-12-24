import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { collectEnvironmentReads, renderEnvironmentReads } from '../../src/catalog/environment-reference.js';
import { auditPackContents } from '../../src/security/pack-contents-policy.js';

let temporary: string | undefined;
// Une seule analyse de tout src/ pour les tests qui portent sur le dépôt réel. Elle prend
// 2 à 5 s au repos mais 20 à 50 s sous la charge de la suite complète : elle se fait donc
// une fois, dans un hook au délai explicite, et non dans le délai de 20 s de chaque test.
const LIVE_SCAN_TIMEOUT_MS = 180_000;
let liveEntriesCache: ReturnType<typeof collectEnvironmentReads> | undefined;
const liveEntries = () => {
  if (!liveEntriesCache) throw new Error('analyse de src/ absente : le hook beforeAll a échoué');
  return liveEntriesCache;
};
beforeAll(() => { liveEntriesCache = collectEnvironmentReads(process.cwd()); }, LIVE_SCAN_TIMEOUT_MS);
afterEach(() => { if (temporary) fs.rmSync(temporary, { recursive: true, force: true }); });
it('M-007 inventories literal reads, aliases and destructuring without inventing dynamic keys or writes', () => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'env-reference-'));
  fs.mkdirSync(path.join(temporary, 'src'));
  fs.writeFileSync(path.join(temporary, 'src', 'fixture.ts'), `
    // process.env.COMMENT_ONLY
    const text = 'process.env.STRING_ONLY';
    const alias = process.env;
    const a = process.env.DIRECT;
    const b = alias['BRACKET'];
    const FLAG = 'CONSTANT_KEY';
    const c = alias[FLAG];
    const { DESTRUCTURED: renamed } = process.env;
    function read(env: NodeJS.ProcessEnv) { return env.PARAMETER; }
    process.env.WRITE_ONLY = 'value';
    delete process.env.DELETE_ONLY;
    const dynamic = process.env[key];
    function wrapper(options: { env?: NodeJS.ProcessEnv; width: number }) { return options.width; }
    function typed(env: NodeJS.ProcessEnv | undefined) { return env?.TYPED_OPTIONAL; }
    function unrelated(alias: { SHADOW_ONLY: string }) { return alias.SHADOW_ONLY; }
  `);
  expect(collectEnvironmentReads(temporary).map(row => row.name)).toEqual(['BRACKET', 'CONSTANT_KEY', 'DESTRUCTURED', 'DIRECT', 'PARAMETER', 'TYPED_OPTIONAL']);
});
it('M-007 keeps the generated section reproducible and covers every literal env name in CLAUDE.md docs/testing-gotchas.md and .claude/rules/architecture.md', () => {
  const entries = liveEntries();
  const page = fs.readFileSync('docs/environment-variables.md', 'utf8').replace(/\r\n/g, '\n');
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  expect(page).toContain(renderEnvironmentReads(entries, `https://github.com/phuetz/code-buddy/blob/v${version}/`));
  const names = new Set(entries.map(row => row.name));
  for (const guide of ['CLAUDE.md', 'docs/testing-gotchas.md', '.claude/rules/architecture.md'].map(file => fs.readFileSync(file, 'utf8'))) for (const match of guide.matchAll(/\b(?:CODEBUDDY_[A-Z0-9_]+|[A-Z][A-Z0-9_]*(?:_API_KEY|_HOST|_BASE_URL)|JWT_SECRET|YOLO_MODE|MAX_COST)\b/g)) {
    if (/^\.(?:md|json|toml)\b/.test(guide.slice(match.index! + match[0].length))) continue;
    expect(names.has(match[0]), match[0]).toBe(true);
  }
});
it('M-007 explicitly includes the reference page in the npm package boundary', () => {
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { files: string[] };
  expect(manifest.files).toContain('docs/environment-variables.md');
  expect(auditPackContents(['docs/environment-variables.md']).ok).toBe(true);
  expect(auditPackContents(['docs/environment-variables-private.md']).ok).toBe(false);
});

it('reprise M-007 — inclut les six noms littéraux en minuscules réellement lus', () => {
  const names = new Set(liveEntries().map(row => row.name));
  for (const name of ['http_proxy', 'https_proxy', 'no_proxy', 'npm_execpath', 'npm_package_version', 'container']) {
    expect(names.has(name), name).toBe(true);
  }
});

it('vague 2 — la sélection locale d’outils est une lecture littérale inventoriée et documentée', () => {
  const entries = liveEntries();
  const row = entries.find(entry => entry.name === 'CODEBUDDY_LOCAL_TOOLS');
  expect(row, 'CODEBUDDY_LOCAL_TOOLS doit être lu littéralement dans src/').toBeDefined();
  const page = fs.readFileSync('docs/environment-variables.md', 'utf8').replace(/\r\n/g, '\n');
  const manual = page.slice(0, page.indexOf('<!-- BEGIN GENERATED ENV READS -->'));
  expect(manual).toMatch(/^\| `CODEBUDDY_LOCAL_TOOLS` \|/m);
});

it('documents the user-data scan limit and its operator-only policy', () => {
  const page = fs.readFileSync('docs/environment-variables.md', 'utf8').replace(/\r\n/g, '\n');
  const section = page.split('## Variables apportées par la réunion sécurité')[1]?.split('## ')[0] ?? '';
  const row = section.split('\n').find(line => line.startsWith('| `CODEBUDDY_USER_DATA_SCAN_LIMIT` |')) ?? '';
  expect(row).toMatch(/100[ \u00a0]000/);
  expect(row).toContain('src/config/data/user-data-scope.json');
  expect(row).toContain('git ls-files');
  expect(row).toContain('skipDirectories');
  expect(row).toMatch(/données ignorés?|fichiers de données ignorés/i);
  expect(row).toMatch(/\.env.*ignoré/i);
  expect(row).toMatch(/environnement qui lance Buddy/i);
});

it('inventories dynamic JSON env tables (client-runtime.json), named Record env params, ternaries, helpers and Zod env schemas without unrelated Records', () => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'env-reference-'));
  fs.mkdirSync(path.join(temporary, 'src', 'config', 'data'), { recursive: true });
  fs.writeFileSync(path.join(temporary, 'src', 'config', 'data', 'client-runtime.json'), JSON.stringify({
    env: { requestTimeout: 'CODEBUDDY_REQUEST_TIMEOUT_MS' },
    agentEnv: { codebuddyVisionGroundingModel: 'CODEBUDDY_VISION_GROUNDING_MODEL' },
  }, null, 2));
  fs.writeFileSync(path.join(temporary, 'src', 'readers.ts'), `
    import { z } from 'zod';
    function fromRecord(env: Record<string, string | undefined>) { return env.CODEBUDDY_SCIENCE_BUDGET; }
    function fromOther(map: Record<string, string | undefined>) { return map.UNRELATED_RECORD_KEY; }
    function ternary(flag: boolean) { return process.env[flag ? 'CODEBUDDY_SPEECH_STT_BUDGET_MS' : 'CODEBUDDY_SPEECH_TTS_BUDGET_MS']; }
    function viaHelper(e: Record<string, string | undefined>) { return readEnv(e, ['CODEBUDDY_AUXILIARY_MODEL']); }
    const WeatherSchema = z.object({ CODEBUDDY_WEATHER_FORMAT: z.string() });
    export function loadWeather(env: NodeJS.ProcessEnv = process.env) { return WeatherSchema.parse(env); }
  `);
  expect(collectEnvironmentReads(temporary).map(row => row.name)).toEqual([
    'CODEBUDDY_AUXILIARY_MODEL',
    'CODEBUDDY_REQUEST_TIMEOUT_MS',
    'CODEBUDDY_SCIENCE_BUDGET',
    'CODEBUDDY_SPEECH_STT_BUDGET_MS',
    'CODEBUDDY_SPEECH_TTS_BUDGET_MS',
    'CODEBUDDY_VISION_GROUNDING_MODEL',
    'CODEBUDDY_WEATHER_FORMAT',
  ]);
});

it('includes CODEBUDDY_VISION_GROUNDING_MODEL in both the generated table and manual prose', () => {
  const names = new Set(liveEntries().map(row => row.name));
  expect(names.has('CODEBUDDY_VISION_GROUNDING_MODEL')).toBe(true);
  const page = fs.readFileSync('docs/environment-variables.md', 'utf8').replace(/\r\n/g, '\n');
  const manual = page.slice(0, page.indexOf('<!-- BEGIN GENERATED ENV READS -->'));
  expect(manual).toContain('`CODEBUDDY_VISION_GROUNDING_MODEL`');
});
