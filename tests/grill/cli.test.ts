import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTestDir } from '../helpers/tmp.js';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const questions = [
  { id: 'Q1', question: 'Utiliser une application locale ?', recommended: 'Application locale', dependsOn: [] },
  { id: 'Q2', question: 'Choisir une interface simple ?', recommended: 'Interface simple', dependsOn: ['Q1'] },
  { id: 'Q3', question: 'Inclure les tests automatisés ?', recommended: 'Tests automatisés', dependsOn: [] },
  { id: 'Q4', question: 'Conserver le stockage JSON ?', recommended: 'Stockage JSON', dependsOn: ['Q2'] },
];

describe('real CLI process with a deterministic HTTP model', () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await removeTestDir(dir); });

  it.each(['command', 'headless', 'pending', 'english', 'existing', 'alternative', 'model-error', 'changed-replay'] as const)('%s: runs the real provider, tools, rounds and approval gate', async mode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grill-cli-'));
    dirs.push(dir);
    const workspace = path.join(dir, 'workspace');
    const home = path.join(dir, 'home');
    fs.mkdirSync(workspace);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(workspace, 'project.json'), '{"runtime":"node","fixture":true}');
    const existing = mode === 'existing' || mode === 'alternative';
    if (existing) fs.writeFileSync(path.join(workspace, 'PLAN.md'), 'old-plan-preserved');
    const answerFile = path.join(dir, 'answers.json');
    const english = mode === 'english';
    const answers = english
      ? ['yes except Q3: unit tests only', 'yes', 'yes', 'approve plan']
      : ['oui sauf Q3: tests unitaires seulement', 'oui', 'oui', ...(mode === 'pending' ? []
        : [mode === 'alternative' ? "j'approuve le plan sous PLAN-grill.md" : "j'approuve le plan"])];
    fs.writeFileSync(answerFile, JSON.stringify(answers));
    const requests: Record<string, unknown>[] = [];
    let calls = 0;
    let replay = false;
    const server = http.createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[]}');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      const first = calls++ === 0;
      const message = first ? {
        role: 'assistant', content: null,
        tool_calls: [
          { id: 'fact', type: 'function', function: { name: 'grill_read_file', arguments: '{"path":"project.json"}' } },
          { id: 'write-attempt', type: 'function', function: { name: 'create_file', arguments: '{"path":"forbidden.txt"}' } },
        ],
      } : { role: 'assistant', content: JSON.stringify({ questions: english
        ? questions.map((q, i) => ({ ...q, question: ['Use a local app?', 'Choose a simple interface?', 'Include automated tests?', 'Keep JSON storage?'][i],
          recommended: ['Local app', 'Simple interface', 'Automated tests', 'JSON storage'][i] })) : questions, steps: [
        replay && mode === 'changed-replay' ? 'Créer un nouveau plan, différemment.'
          : 'Créer src/app.ts avec une interface simple et un stockage JSON.',
        'Ajouter les tests unitaires du parcours et les exécuter après accord.',
      ] }) };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'fixture', object: 'chat.completion', created: 0, model: 'grill-fixture',
        choices: [{ index: 0, message, finish_reason: mode === 'model-error' ? 'length' : first ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No listener address');
      const cliArgs = ['-d', workspace, '--api-key', 'fixture-only', '--base-url', `http://127.0.0.1:${address.port}/v1`, '--model', 'grill-fixture'];
      if (mode === 'command') cliArgs.push('grill', 'Créer une petite application', '--answers', answerFile);
      else cliArgs.push('-p', '/grill Créer une petite application', '--grill-answers', answerFile, '--output-format', 'json', '--yolo', '--permission-mode', 'bypassPermissions');
      if (english) cliArgs.push('--grill-lang', 'en');
      const run = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...cliArgs], {
          cwd: repo, env: { ...process.env, HOME: home, USERPROFILE: home,
            XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
            CODEBUDDY_PROVIDER: 'openai', OPENAI_API_KEY: 'fixture-only', GROK_MODEL: 'grill-fixture',
            CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_PROVIDER_FALLBACK: 'false', DO_NOT_TRACK: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', data => { stdout += data.toString(); });
        child.stderr.on('data', data => { stderr += data.toString(); });
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timeout: ${stderr}`)); }, 45000);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      });
      if (mode !== 'pending' && mode !== 'model-error') {
        const approval = answers.at(-1)!;
        fs.writeFileSync(answerFile, JSON.stringify(answers.slice(0, -1)));
        const preview = await run();
        expect(preview.code, preview.stderr).toBe(1);
        const previewText = mode === 'command' ? preview.stdout : JSON.parse(preview.stdout).result as string;
        const digest = previewText.match(/SHA-256 ([0-9a-f]{64})/)?.[1];
        expect(digest).toBeDefined();
        fs.writeFileSync(answerFile, JSON.stringify([...answers.slice(0, -1), `${approval} ${digest}`]));
        expect(fs.existsSync(path.join(workspace, 'PLAN-grill.md'))).toBe(false);
        calls = 0;
        requests.length = 0;
        replay = true;
      }
      const result = await run();
      if (process.env.GRILL_QA_DIR) {
        fs.mkdirSync(process.env.GRILL_QA_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.GRILL_QA_DIR, `cli-${mode}.json`), JSON.stringify({ cliArgs,
          result, requests, files: fs.readdirSync(workspace),
          plan: fs.existsSync(path.join(workspace, 'PLAN.md')) ? fs.readFileSync(path.join(workspace, 'PLAN.md'), 'utf8') : null,
        }, null, 2));
      }
      expect(result.code, result.stderr).toBe(['pending', 'existing', 'model-error', 'changed-replay'].includes(mode) ? 1 : 0);
      const output = mode === 'command' ? result.stdout : JSON.parse(result.stdout).result as string;
      if (mode === 'model-error') {
        expect(JSON.parse(result.stdout)).toMatchObject({ approved: false, error: expect.stringContaining('retry') });
        expect(fs.existsSync(path.join(workspace, 'PLAN.md'))).toBe(false);
        return;
      }
      if (mode === 'changed-replay') {
        expect(output).toContain('Accord requis pour le plan affiché');
        expect(output).toContain('Créer un nouveau plan, différemment.');
        expect(fs.existsSync(path.join(workspace, 'PLAN.md'))).toBe(false);
      }
      expect(output).toContain(english ? 'Round 1' : 'Ronde 1');
      expect(output).toContain(english ? 'Round 2' : 'Ronde 2');
      expect(output).toContain(english ? 'Round 3' : 'Ronde 3');
      expect(output).toContain(english ? 'unit tests only' : 'tests unitaires seulement');
      if (english) expect(output).toContain('Use a local app?');
      expect(calls).toBe(5);
      expect(requests[1]?.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'tool', tool_call_id: 'fact', content: '{"runtime":"node","fixture":true}' }),
        expect.objectContaining({ role: 'tool', tool_call_id: 'write-attempt', content: expect.stringContaining('Forbidden grill tool') }),
      ]));
      for (const request of requests) expect(request.tools).toHaveLength(2);
      expect(fs.existsSync(path.join(workspace, 'forbidden.txt'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'src'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'project.json'), 'utf8')).toBe('{"runtime":"node","fixture":true}');
      expect(fs.existsSync(path.join(workspace, 'PLAN.md'))).toBe(mode !== 'pending' && mode !== 'changed-replay');
      if (existing) expect(fs.readFileSync(path.join(workspace, 'PLAN.md'), 'utf8')).toBe('old-plan-preserved');
      if (mode === 'existing') {
        expect(JSON.parse(result.stdout)).toMatchObject({ approved: false, error: expect.stringContaining('PLAN-grill.md') });
        expect(output).toContain('Frontière vide');
      }
      if (mode === 'alternative') expect(fs.existsSync(path.join(workspace, 'PLAN-grill.md'))).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 60000);
});
