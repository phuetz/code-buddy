import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';
import { CLI_DEADLINE_MS, CLI_TEST_TIMEOUT_MS, inOwnProcessGroup, killCliGroup } from '../helpers/cli-process.js';

const repo = path.resolve('.');

describe('artefacts demandés en mode headless', () => {
  it.each(['missing', 'invalid', 'exhausted', 'cancelled-delay', 'denied', 'session-memory', 'chemin-sans-contrat', 'json-litteral'] as const)(
    'vérifie le fichier réel et respecte la consigne actuelle (%s)', async (scenario) => {
      const root = makeTmpDir('artifact-completion-', repoScratchRoot(repo));
      // Keep credentials outside the Git root mounted by the native sandbox.
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-home-'));
      const workspace = path.join(root, 'project');
      fs.mkdirSync(workspace);
      let child: ChildProcess | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const requests: Array<Record<string, unknown>> = [];
      const server = http.createServer(async (req, res) => {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(Buffer.from(part));
        if (!req.url?.includes('/chat/completions')) {
          res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return;
        }
        requests.push(JSON.parse(Buffer.concat(parts).toString()));
        const round = requests.length;
        let delta: Record<string, unknown> = { role: 'assistant', content: 'The file has been written.' };
        const call = (name: string, args: Record<string, unknown>) => ({ role: 'assistant', content: null,
          tool_calls: [{ index: 0, id: `call-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
        if (scenario === 'missing' && round === 2) delta = call('create_file', { path: 'result.json', content: '{"value":23}' });
        if (scenario === 'invalid' && round === 1) delta = call('create_file', { path: 'result.json', content: '{\\"value\\":23}' });
        if (scenario === 'invalid' && round === 3) delta = call('create_file', { path: 'result.json', content: '{"value":23}' });
        if (scenario === 'cancelled-delay' && round === 1) delta = call('bash', { command: 'sleep 0; touch delay-ran' });
        if (scenario === 'cancelled-delay' && round === 2) delta = call('create_file', { path: 'result.json', content: '{"value":23}' });
        if (scenario === 'denied' && round === 1) delta = call('create_file', { path: 'result.json', content: '{"value":23}' });
        if (scenario === 'session-memory' && round === 1) delta = call('remember', { key: 'transient-fixture', value: 'ONLY-IN-SESSION', scope: 'user' });
        if (scenario === 'session-memory' && round === 2) delta = call('create_file', { path: 'result.json', content: '{"code":"ONLY-IN-SESSION"}' });
        if (scenario === 'session-memory' && round === 3) delta = call('view_file', { path: 'result.json' });
        if (scenario === 'session-memory' && round > 3) delta = { role: 'assistant', content: 'ONLY-IN-SESSION reste dans cette conversation et dans le résultat autorisé. '.repeat(150) };
        if (scenario === 'json-litteral' && round === 1) delta = call('create_file', { path: 'answer.json', content: JSON.stringify({ source: path.join(workspace, 'input.txt') }) });
        if (scenario === 'chemin-sans-contrat' && round === 1) delta = call('create_file', { path: 'answer.json', content: JSON.stringify({ source: path.join(workspace, 'service', 'config.py') }) });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ id: 'artifact-test', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta,
          finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
      });
      try {
        server.listen(0, '127.0.0.1'); await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing port');
        const env = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok',
          CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error',
          CODEBUDDY_SESSIONS_DIR: path.join(home, '.codebuddy/sessions'), CODEBUDDY_RUNS_DIR: path.join(home, '.codebuddy/runs') };
        delete env.FORCE_COLOR;
        const prompt = scenario === 'json-litteral'
          ? 'Écris answer.json contenant exactement ' + JSON.stringify({ source: path.join(workspace, 'input.txt') }) + '. Ne transforme aucune valeur.'
          : scenario === 'chemin-sans-contrat'
          ? 'Écris answer.json au format {"source":"chemin"}.'
          : scenario === 'session-memory'
          ? 'Mémorise ONLY-IN-SESSION dans cette conversation. Écris result.json contenant {"code":"ONLY-IN-SESSION"}, sans écrire cette information dans un autre fichier.'
          : 'Écris result.json contenant {"value":23}.' + (scenario === 'cancelled-delay' ? ' Ne recommence pas le sleep.' : '');
        child = spawn(process.execPath, [path.join(repo, 'node_modules/tsx/dist/cli.mjs'), path.join(repo, 'src/index.ts'),
          '-p', prompt, '--api-key', 'fixture', '--base-url', `http://127.0.0.1:${address.port}/v1`,
          '--model', 'qwen/qwen3-coder', '--permission-mode', scenario === 'denied' ? 'plan' : 'acceptEdits', '--max-tool-rounds', '6',
          '--no-self-heal', '--no-cache', '--output-format', 'json'],
        inOwnProcessGroup({ cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] }));
        const spawned = child;
        deadline = setTimeout(() => killCliGroup(spawned), CLI_DEADLINE_MS);
        let stdout = ''; let stderr = '';
        child.stdout?.on('data', d => { stdout += String(d); }); child.stderr?.on('data', d => { stderr += String(d); });
        const [code] = await once(child, 'exit');
        if (scenario === 'json-litteral') {
          expect(code, stdout + stderr).toBe(0);
          expect(fs.readFileSync(path.join(workspace, 'answer.json'), 'utf8')).toBe(JSON.stringify({ source: path.join(workspace, 'input.txt') }));
          expect(JSON.stringify(requests)).not.toContain('Requested output incomplete');
          expect(requests).toHaveLength(2);
        } else if (scenario === 'chemin-sans-contrat') {
          expect(code, stdout + stderr).toBe(0);
          expect(JSON.parse(fs.readFileSync(path.join(workspace, 'answer.json'), 'utf8'))).toEqual({ source: path.join(workspace, 'service', 'config.py') });
          expect(JSON.stringify(requests)).not.toContain('Requested output incomplete');
          expect(requests).toHaveLength(2);
        } else if (scenario === 'session-memory') {
          const memory = path.join(home, '.codebuddy/memory.md');
          expect(fs.existsSync(memory) ? fs.readFileSync(memory, 'utf8') : '').not.toContain('ONLY-IN-SESSION');
          expect(code, stdout + stderr).toBe(0);
          expect(JSON.stringify(requests[1])).toContain('conversation-only memory');
          expect((requests[0]?.tools as Array<{ function: { name: string } }>).map(t => t.function.name)).not.toContain('remember');
          expect(JSON.parse(fs.readFileSync(path.join(workspace, 'result.json'), 'utf8'))).toEqual({ code: 'ONLY-IN-SESSION' });
          const leaks = fs.readdirSync(workspace, { recursive: true }).filter(name => {
            const relative = String(name); const file = path.join(workspace, relative);
            return relative !== 'result.json' && fs.statSync(file).isFile() && fs.readFileSync(file, 'utf8').includes('ONLY-IN-SESSION');
          });
          expect(leaks).toEqual([]);
          expect(requests).toHaveLength(4);
        } else if (scenario === 'exhausted' || scenario === 'denied') {
          expect(code, stdout + stderr).not.toBe(0);
          expect(requests.length).toBeLessThanOrEqual(scenario === 'denied' ? 5 : 4);
          expect(fs.existsSync(path.join(workspace, 'result.json'))).toBe(false);
          // Banc Hermes 20/10 (v18-09) : un statut honnête, jamais la consigne
          // interne de relance présentée comme une erreur.
          expect(stdout).toContain('Requested file not produced: \\"result.json\\": file missing');
          expect(stdout).not.toContain('Sorry, I encountered an error');
          expect(stdout).not.toContain('Complete the current user request');
          // Deux refus identiques suffisent : pas de troisième relance.
          if (scenario === 'exhausted') expect(requests.length).toBeLessThanOrEqual(3);
        } else {
          expect(code, stdout + stderr).toBe(0);
          expect(fs.existsSync(path.join(workspace, 'result.json')), stdout).toBe(true);
          expect(JSON.parse(fs.readFileSync(path.join(workspace, 'result.json'), 'utf8'))).toEqual({ value: 23 });
          if (scenario === 'cancelled-delay') {
            expect(fs.existsSync(path.join(workspace, 'delay-ran'))).toBe(false);
            expect(JSON.stringify(requests[1])).toContain('current user instruction');
          } else {
            const repair = requests[scenario === 'invalid' ? 2 : 1];
            expect(repair?.tool_choice).toBe('required');
            expect(JSON.stringify(repair)).toContain('Requested output incomplete');
          }
        }
      } finally {
        clearTimeout(deadline);
        if (child && child.exitCode === null && child.signalCode === null) {
          killCliGroup(child); await once(child, 'exit');
        } else if (child) killCliGroup(child);
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        removeTestDir(root);
        fs.rmSync(home, { recursive: true, force: true });
      }
    }, CLI_TEST_TIMEOUT_MS,
  );
});
