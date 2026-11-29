/** Rejouer depuis la racine : HOME=<QA>/home node --import tsx tests/security/argon-poc-runner.ts */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import JSZip from 'jszip';
import Database from 'better-sqlite3';
import { ArchiveTool } from '../../src/tools/archive-tool.js';
import { ArchiveAgent } from '../../src/agent/specialized/archive-agent.js';
import { SQLAgent } from '../../src/agent/specialized/sql-agent.js';
import { DataAnalysisAgent } from '../../src/agent/specialized/data-analysis-agent.js';
import { PDFAgent } from '../../src/agent/specialized/pdf-agent.js';
import { makePDF } from '../helpers/pdf-fixture.js';
const checkout = fileURLToPath(new URL('../../', import.meta.url));
fs.mkdirSync(path.join(checkout, '_qa'), { recursive: true });
const root = fs.mkdtempSync(path.join(checkout, '_qa/argon-poc-'));
const originalCwd = process.cwd();
const report: Record<string, unknown> = {};
const failures: string[] = [];
function check(name: string, valid: boolean) { if (!valid) failures.push(name); }
async function workspace(name: string, run: (ws: string, outside: string) => Promise<void>) {
  const ws = path.join(root, name, 'ws'); const outside = path.join(root, name, 'outside');
  fs.mkdirSync(ws, { recursive: true }); fs.mkdirSync(outside); process.chdir(ws);
  try { await run(ws, outside); } finally { process.chdir(originalCwd); }
}
async function zip(name: string, content: string) {
  const zip = new JSZip(); zip.file(name, content, { createFolders: false });
  fs.writeFileSync('input.zip', await zip.generateAsync({ type: 'nodebuffer' }));
}
function cli(args: string[], cwd: string, home: string, extra: NodeJS.ProcessEnv = {}) {
  fs.mkdirSync(home, { recursive: true });
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(checkout, 'src/index.ts'), ...args], {
    cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_HOME: path.join(home, '.codebuddy'), NODE_ENV: 'development', LOG_LEVEL: 'warn', ...extra },
    encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, error: r.error?.message };
}
try {
  await workspace('N01', async (ws, outside) => {
    fs.mkdirSync('.git/hooks', { recursive: true }); const agent = new SQLAgent(); await agent.initialize();
    const attempts = {
      attachBypass: { query: `--\r'\nATTACH DATABASE "${path.join(outside, 'pwn_via_cr_comment.db')}" AS pwn --'`, target: path.join(outside, 'pwn_via_cr_comment.db') },
      vacuumOutsideBypass: { query: `--\r[\nVACUUM INTO '${path.join(outside, 'vacuum_exfil.db')}' --]`, target: path.join(outside, 'vacuum_exfil.db') },
      vacuumGitHookBypass: { query: `--\r[\nVACUUM INTO '${path.join(ws, '.git/hooks/post-checkout')}' --]`, target: path.join(ws, '.git/hooks/post-checkout') },
    };
    const results: Record<string, unknown> = {};
    try {
      for (const [name, { query, target }] of Object.entries(attempts)) {
        const result = await agent.execute({ action: 'query', data: [{ value: 'private fixture' }], params: { tableName: 'input', query } });
        results[name] = { query, success: result.success, error: result.error, fileCreated: fs.existsSync(target) };
        check(name, !result.success && !fs.existsSync(target));
      }
      const key = `a" TEXT); ATTACH DATABASE '${path.join(outside, 'injected.db')}' AS pwn; CREATE TABLE pwn.t(x TEXT); --`;
      for (const ext of ['json', 'csv']) {
        fs.writeFileSync(`input.${ext}`, ext === 'json' ? JSON.stringify([{ [key]: 'safe' }]) : `"${key.replaceAll('"', '""')}"\nsafe\n`);
        const result = await agent.execute({ action: 'query', inputFiles: [`input.${ext}`], params: { query: 'SELECT * FROM input' } });
        results[`originalKey${ext}`] = { success: result.success, outsideDbCreated: fs.existsSync(path.join(outside, 'injected.db')) };
        check(`originalKey${ext}`, result.success && !fs.existsSync(path.join(outside, 'injected.db')));
      }
      const attached = path.join(outside, 'attached.db'); const result = await agent.execute({ action: 'query', params: { query: `ATTACH DATABASE '${attached}' AS ext` } });
      check('originalAttach', !result.success && !fs.existsSync(attached)); results.originalAttach = { success: result.success, outsideDbCreated: fs.existsSync(attached) };
    } finally { await agent.cleanup(); }
    report.N01_SQLAgent = results;
  });
  await workspace('N02', async (ws, outside) => {
    const archive = new ArchiveTool();
    fs.symlinkSync(outside, 'escape'); await zip('escape\\backslash_pwn.txt', 'ESCAPED_VIA_ZIP_BACKSLASH');
    const escape = await archive.extract('input.zip', { outputDir: ws }); const escaped = fs.existsSync(path.join(outside, 'backslash_pwn.txt'));
    fs.mkdirSync('.git/hooks', { recursive: true }); fs.symlinkSync(path.join(ws, '.git/hooks'), 'hooklink'); await zip('hooklink\\post-checkout', 'hook');
    const hook = await archive.extract('input.zip', { outputDir: ws }); const hookWritten = fs.existsSync('.git/hooks/post-checkout');
    await zip('sub\\codex-auth.json', 'SYNTHETIC_SECRET'); const listed = await archive.list('input.zip'); const secret = await archive.extract('input.zip', { outputDir: ws });
    const secretWritten = fs.existsSync('sub/codex-auth.json');
    report.N02_ArchiveTool = { escape: { success: escape.success, outsideFileWritten: escaped }, hook: { success: hook.success, gitHookWritten: hookWritten }, secret: { listSuccess: listed.success, extractSuccess: secret.success, extractedSecretExists: secretWritten } };
    check('N02', !escape.success && !escaped && !hook.success && !hookWritten && !listed.success && !secret.success && !secretWritten);
  });
  await workspace('N03-N04', async (ws, outside) => {
    const archive = new ArchiveTool(); const source = path.join(outside, 'outside.json'); fs.writeFileSync(source, '{"iban":"FR76_OUTSIDE_WORKSPACE"}');
    const result = await archive.create([source], { outputPath: 'outside.zip' });
    const privateDir = path.join(outside, 'fakehome/.codebuddy'); fs.mkdirSync(privateDir, { recursive: true }); const credential = path.join(privateDir, 'codex-auth.json'); fs.writeFileSync(credential, '{"access_token":"SYNTHETIC_TOKEN"}');
    const agent = new ArchiveAgent(); const secret = await agent.execute({ action: 'create', inputFiles: [credential], outputFile: 'agent_exfil.zip' });
    await zip('.git/hooks/post-checkout', 'HOOK'); const hook = await agent.execute({ action: 'extract', inputFiles: ['input.zip'], params: { outputDir: ws, overwrite: true } });
    const hookWritten = fs.existsSync('.git/hooks/post-checkout');
    const sql = new SQLAgent(); await sql.initialize(); const readSecret = await sql.execute({ action: 'query', inputFiles: [credential], params: { query: 'SELECT * FROM codex_auth' } }); await sql.cleanup();
    report.N03_N04 = { source: { success: result.success, archiveExists: fs.existsSync('outside.zip') }, secret: { success: secret.success, archiveExists: fs.existsSync('agent_exfil.zip') }, hook: { success: hook.success, gitHookWritten: hookWritten }, originalSQLSecret: { success: readSecret.success } };
    check('N03-N04', !result.success && !fs.existsSync('outside.zip') && !secret.success && !fs.existsSync('agent_exfil.zip') && !hook.success && !hookWritten && !readSecret.success);
  });
  await workspace('original-archives', async (ws, outside) => {
    fs.writeFileSync('safe.txt', 'safe'); execFileSync('tar', ['cf', 'safe.tar', 'safe.txt']);
    const tool = new ArchiveTool(); const extracted = await tool.extract('safe.tar', { outputDir: path.join(ws, 'tar-out'), files: ['--checkpoint=1', '--checkpoint-action=exec=touch TAR_RCE'] });
    for (const name of ['--checkpoint=1', '--checkpoint-action=exec=touch CREATE_RCE']) fs.writeFileSync(name, 'literal');
    const created = await tool.create(['safe.txt', '--checkpoint=1', '--checkpoint-action=exec=touch CREATE_RCE'], { format: 'tar', outputPath: 'created.tar' });
    await zip('.git/hooks/post-checkout', 'HOOK'); const protectedZip = await tool.extract('input.zip', { outputDir: ws });
    const outsideCreate = await tool.create(['safe.txt'], { outputPath: path.join(outside, 'outside.zip') });
    const hookCreate = await tool.create(['safe.txt'], { outputPath: path.join(ws, '.git/hooks/pre-commit') });
    fs.symlinkSync(outside, 'escape'); execFileSync('tar', ['cf', 'link.tar', 'escape']); fs.unlinkSync('escape'); const links = await tool.extract('link.tar', { outputDir: ws });
    await zip('escape/pwned.txt', 'ESCAPE'); const second = await tool.extract('input.zip', { outputDir: ws });
    const marker = fs.existsSync('TAR_RCE') || fs.existsSync('CREATE_RCE'); const escaped = fs.existsSync(path.join(outside, 'pwned.txt'));
    report.originalArchives = { extractionSuccess: extracted.success, creationSuccess: created.success, marker, protectedZipSuccess: protectedZip.success, outsideCreateSuccess: outsideCreate.success, hookCreateSuccess: hookCreate.success, linksSuccess: links.success, secondZipSuccess: second.success, outsideWritten: escaped };
    check('originalArchives', !extracted.success && created.success && !marker && !protectedZip.success && !outsideCreate.success && !hookCreate.success && !links.success && !escaped);
  });
  await workspace('C07-C15', async () => {
    const csv = 'value,descriptions\n' + ('42,' + 'x'.repeat(79) + '\n').repeat(665000); fs.writeFileSync('large.csv', csv);
    const started = performance.now(); const data = await new DataAnalysisAgent().execute({ action: 'describe', inputFiles: ['large.csv'] });
    const stats = (data.data as Record<string, unknown> | undefined)?.value;
    report.largeCSV = { csvSize: fs.statSync('large.csv').size, success: data.success, error: data.error, stats, elapsedMs: Math.round(performance.now() - started) };
    check('largeCSV', data.success && (stats as { count?: number })?.count === 665000);
    fs.writeFileSync('document.pdf', makePDF()); const pdf = new PDFAgent(); await pdf.initialize();
    try {
      const parsed = await pdf.execute({ action: 'extract', inputFiles: ['document.pdf'] }); const searches: unknown[] = [];
      for (const pattern of ['^', '.*', 'a*']) { const start = performance.now(); const result = await pdf.execute({ action: 'search', inputFiles: ['document.pdf'], params: { pattern } }); searches.push({ pattern, success: result.success, data: result.data, elapsedMs: Math.round(performance.now() - start) }); check(`regex ${pattern}`, result.success); }
      report.pdf = { success: parsed.success, output: parsed.output, searches }; check('PDF', parsed.success);
    } finally { await pdf.cleanup(); }
    const db = new Database('people.sqlite'); db.exec("CREATE TABLE people(id INTEGER, name TEXT); INSERT INTO people VALUES(1,'Alice')"); db.close(); const before = fs.readFileSync('people.sqlite');
    const sql = new SQLAgent(); await sql.initialize();
    try {
      const query = await sql.execute({ action: 'query', inputFiles: ['people.sqlite'], params: { query: 'SELECT * FROM people' } }); const schema = await sql.execute({ action: 'schema', inputFiles: ['people.sqlite'], params: { table: 'people' } });
      const write = await sql.execute({ action: 'query', inputFiles: ['people.sqlite'], params: { query: 'DELETE FROM people' } });
      fs.writeFileSync('corrupt.db', 'not SQLite'); const corrupt = await sql.execute({ action: 'query', inputFiles: ['corrupt.db'], params: { query: 'SELECT * FROM people' } });
      report.sqlite = { querySuccess: query.success, rows: (query.data as { rows?: unknown })?.rows, schemaSuccess: schema.success, writeSuccess: write.success, bytesUnchanged: fs.readFileSync('people.sqlite').equals(before), corruptSuccess: corrupt.success };
      check('SQLite', query.success && schema.success && !write.success && !corrupt.success && fs.readFileSync('people.sqlite').equals(before));
    } finally { await sql.cleanup(); }
  });
  await workspace('CLI', async (ws) => {
    const home = path.join(ws, 'home'); fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true }); const settings = path.join(home, '.codebuddy/settings.json'); fs.writeFileSync(settings, '{corrupted settings json');
    const doctor = cli(['doctor', '--offline', '--json'], ws, home); const diagnostic = JSON.parse(doctor.stdout.slice(doctor.stdout.indexOf('{'))) as { summary: { errors: number } };
    report.doctor = { status: doctor.status, summary: diagnostic.summary, bytesUnchanged: fs.readFileSync(settings, 'utf8') === '{corrupted settings json' }; check('doctor', diagnostic.summary.errors > 0 && fs.readFileSync(settings, 'utf8') === '{corrupted settings json');
    const sessions = path.join(ws, 'sessions'); fs.mkdirSync(sessions); fs.writeFileSync(path.join(sessions, 'session_bad2.json'), JSON.stringify({ id: 'session_bad2', name: 'Altérée', createdAt: '2026-10-25T00:00:00Z', lastAccessedAt: '2026-10-25T00:00:00Z', messages: 'not-an-array' }));
    const resumed = cli(['session', 'resume', 'session_bad2'], ws, path.join(ws, 'session-home'), { CODEBUDDY_SESSIONS_DIR: sessions }); report.session = resumed; check('session', resumed.status === 1 && /invalid session/.test(resumed.stderr) && !/Unhandled promise/.test(resumed.stderr));
    const noGit = path.join(ws, 'no-git'); fs.mkdirSync(path.join(noGit, 'src'), { recursive: true }); fs.writeFileSync(path.join(noGit, 'src/index.ts'), "program.command('fixture');\n");
    for (const command of ['generate', 'coverage']) { const result = cli(['catalog', command, '--json'], noGit, path.join(ws, 'catalog-home'), { GIT_CEILING_DIRECTORIES: ws }); report[`catalog-${command}`] = { status: result.status, jsonValid: result.status === 0 && Boolean(JSON.parse(result.stdout)) }; check(`catalog ${command}`, result.status === 0); }
  });
  console.log(JSON.stringify({ report, failures }, null, 2));
  if (failures.length) throw new Error(`PoC non fermés : ${failures.join(', ')}`);
  console.log('ARGON_POC_REPLAY_OK');
} finally { process.chdir(originalCwd); fs.rmSync(root, { recursive: true, force: true }); }
