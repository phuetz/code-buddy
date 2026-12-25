/**
 * Chasse aux bogues 2026-11-09 (commandes-a-l) — reproduction.
 *
 * src/index.ts déclare --system-prompt-override, --system-prompt-file,
 * --append-system-prompt et --append-system-prompt-file sur le programme
 * racine, mais aucun code ne lit ces options ; et processPromptHeadless crée
 * l'agent avec `undefined` comme systemPromptId, si bien que
 * `--system-prompt <id>` ne sert qu'au mode interactif.
 *
 * Attendu (ce que promet l'aide) : en headless, le message système envoyé au
 * fournisseur est remplacé ou complété par le texte demandé, et
 * `--system-prompt <id>` charge le prompt nommé (ici un prompt utilisateur
 * ~/.codebuddy/prompts/<id>.md sous un HOME jetable).
 *
 * Le fournisseur est un serveur local sur 127.0.0.1 qui enregistre les corps
 * des requêtes : on lit le vrai message système parti sur le fil.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  chatBodies: number;
  systemContents: string[];
}

interface Scratch {
  root: string;
  homeDir: string;
  workDir: string;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPLY = 'CHASSE_9NOV_SYSPROMPT_REPLY';
const bodies: string[] = [];
let server: http.Server;
let port = 0;

function childEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  // Le setup Vitest pose son propre CODEBUDDY_HOME jetable : l'enfant doit lire
  // le profil de CE HOME (agents, prompts), pas celui du processus de test.
  env.CODEBUDDY_HOME = path.join(homeDir, '.codebuddy');
  delete env.GROK_HOME;
  delete env.CODEBUDDY_VITEST_OWNS_CODEBUDDY_HOME;
  env.CODEBUDDY_SESSIONS_DIR = path.join(homeDir, '.codebuddy', 'sessions');
  env.CODEBUDDY_RUNS_DIR = path.join(homeDir, '.codebuddy', 'runs');
  env.CODEBUDDY_AUDIT_DIR = path.join(homeDir, '.codebuddy');
  env.CODEBUDDY_DISABLE_MCP = 'true';
  env.CODEBUDDY_HEADLESS = 'true';
  env.CODEBUDDY_PROVIDER_FALLBACK = 'false';
  env.CODEBUDDY_REQUEST_TIMEOUT_MS = '5000';
  env.LOG_LEVEL = 'error';
  env.NO_COLOR = '1';
  env.CI = '1';
  delete env.GROK_MODEL;
  delete env.CODEBUDDY_MODEL;
  return env;
}

function makeScratch(): Scratch {
  const root = makeTmpDir('chasse-9nov-sysprompt-', repoScratchRoot(repoRoot));
  const homeDir = path.join(root, 'home');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  return { root, homeDir, workDir };
}

function systemContentsOf(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const messages = (parsed as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m): m is { role: string; content: unknown } =>
      typeof m === 'object' && m !== null && ['system', 'developer'].includes((m as { role?: string }).role ?? ''))
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
}

function runCli(scratch: Scratch, prompt: string, extraArgs: string[]): Promise<CliResult> {
  const args = [
    path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.join(repoRoot, 'src', 'index.ts'),
    '--prompt',
    prompt,
    '--api-key',
    'chasse-9nov-test-key',
    '--base-url',
    `http://127.0.0.1:${port}/v1`,
    '--model',
    'chasse-9nov-test-model',
    '--max-tool-rounds',
    '1',
    '--no-self-heal',
    '--ephemeral',
    '--quiet',
    '--disabled-tools',
    '*',
    ...extraArgs,
    '--output-format',
    'text',
  ];
  const before = bodies.length;
  const child = spawn(process.execPath, args, {
    cwd: scratch.workDir,
    env: childEnv(scratch.homeDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const watchdog = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI bloquée pour ${prompt}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 120_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (error) => {
      clearTimeout(watchdog);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(watchdog);
      const chat = bodies.slice(before).filter((body) => body.includes(prompt));
      resolve({
        exitCode,
        stdout,
        stderr,
        chatBodies: chat.length,
        systemContents: chat.flatMap(systemContentsOf),
      });
    });
  });
}

function detail(result: CliResult): string {
  const preview = result.systemContents.map((c) => c.slice(0, 160).replace(/\s+/g, ' ')).join('\n  | ');
  return `exit=${result.exitCode} requêtes=${result.chatBodies}\nsystème (début):\n  | ${preview}\nstdout:\n${result.stdout.slice(0, 300)}\nstderr:\n${result.stderr.slice(0, 1200)}`;
}

function expectSystemPromptCarries(result: CliResult, sentinel: string): void {
  // Témoins : le tour a bien eu lieu et un message système est bien parti.
  expect(result.exitCode, detail(result)).toBe(0);
  expect(result.chatBodies, detail(result)).toBeGreaterThan(0);
  expect(result.systemContents.length, detail(result)).toBeGreaterThan(0);
  // Le comportement promis par l'aide.
  expect(
    result.systemContents.some((content) => content.includes(sentinel)),
    `le message système envoyé ne contient pas ${sentinel}\n${detail(result)}`,
  ).toBe(true);
}

describe('chasse 9/11 — options de prompt système en headless', () => {
  const scratches: Scratch[] = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          id: 'chasse-9nov-sysprompt',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'chasse-9nov-test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('port du serveur local absent');
    port = address.port;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const scratch of scratches) removeTestDir(scratch.root);
  });

  it('--system-prompt-override remplace le prompt système', async () => {
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_OVERRIDE_TEXTE';
    const result = await runCli(scratch, 'Sonde chasse 9/11 override', ['--system-prompt-override', sentinel]);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);

  it('--system-prompt-file remplace le prompt système par le fichier', async () => {
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_OVERRIDE_FICHIER';
    const file = path.join(scratch.root, 'prompt-remplacement.md');
    fs.writeFileSync(file, sentinel, 'utf8');
    const result = await runCli(scratch, 'Sonde chasse 9/11 override fichier', ['--system-prompt-file', file]);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);

  it('--append-system-prompt complète le prompt système', async () => {
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_APPEND_TEXTE';
    const result = await runCli(scratch, 'Sonde chasse 9/11 append', ['--append-system-prompt', sentinel]);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);

  it('--append-system-prompt-file complète le prompt système par le fichier', async () => {
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_APPEND_FICHIER';
    const file = path.join(scratch.root, 'prompt-ajout.md');
    fs.writeFileSync(file, sentinel, 'utf8');
    const result = await runCli(scratch, 'Sonde chasse 9/11 append fichier', ['--append-system-prompt-file', file]);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);

  it('--system-prompt <id> charge le prompt nommé aussi en headless', async () => {
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_PROMPT_NOMME';
    const promptsDir = path.join(scratch.homeDir, '.codebuddy', 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'chasse9nov.md'), `${sentinel}\n`, 'utf8');
    const result = await runCli(scratch, 'Sonde chasse 9/11 prompt nommé', ['--system-prompt', 'chasse9nov']);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);

  it('témoin positif : un prompt système réellement câblé en headless (--agent) est vu sur le fil', async () => {
    // processPromptHeadless applique customAgentConfig.systemPrompt (src/index.ts,
    // setSystemPrompt) : ce cas doit rester VERT, il prouve que le banc voit un
    // changement de prompt système quand le câblage existe.
    const scratch = makeScratch();
    scratches.push(scratch);
    const sentinel = 'CHASSE_9NOV_TEMOIN_AGENT';
    const agentsDir = path.join(scratch.homeDir, '.codebuddy', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'chasse9nov.toml'),
      `name = "Chasse 9 nov"\nsystemPrompt = """\n${sentinel}\n"""\n`,
      'utf8',
    );
    const result = await runCli(scratch, 'Sonde chasse 9/11 témoin agent', ['--agent', 'chasse9nov']);
    expectSystemPromptCarries(result, sentinel);
  }, 180_000);
});
