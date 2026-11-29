import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';

const repo = process.cwd();
const root = await mkdtemp(join(repo, '_qa/questions-live-'));
process.chdir(root);
const secret = 'fixture-question-hmac-not-a-real-secret';
const tokenSecret = 'fixture-android-jwt-not-a-real-secret';
await writeFile(resolve('hmac-fixture'), secret, { mode: 0o600 });
Object.assign(process.env, { CODEBUDDY_ALEXA_QUESTIONS: 'true', CODEBUDDY_MOBILE_PWA: 'false',
  CODEBUDDY_ALEXA_QUESTIONS_PATH: resolve('questions.json'),
  CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE: resolve('hmac-fixture'),
  CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS: '10000', JWT_SECRET: tokenSecret,
  CODEBUDDY_SEMANTIC_GATE: 'false', CODEBUDDY_PREFETCH: 'false', CODEBUDDY_COOKING_TIMERS: 'false', CODEBUDDY_LISA_SELFIE: 'false' });
const { startServer, stopServer } = await import(pathToFileURL(join(repo, 'src/server/index.ts')).href);
const { generateToken } = await import(pathToFileURL(join(repo, 'src/server/auth/jwt.ts')).href);
const { ConfirmationService } = await import(pathToFileURL(join(repo, 'src/utils/confirmation-service.ts')).href);
const { executeAskUserQuestion } = await import(pathToFileURL(join(repo, 'src/tools/ask-user-question-tool.ts')).href);
const output = (value: unknown) => process.stdout.write(`QA_JSON=${JSON.stringify(value)}\n`);
let socket: WebSocket | undefined;
let active: import('node:http').Server | undefined;
try {
  const started = await startServer({ host: '127.0.0.1', port: 0, websocketEnabled: true, authEnabled: true, logging: false });
  active = started.server;
  const address = active.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  socket = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  const frames: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  socket.on('message', bytes => { const event = JSON.parse(String(bytes)); frames.push(event); output({ frame: event }); });
  await new Promise<void>((ok, fail) => { socket!.once('open', ok); socket!.once('error', fail); });
  socket.send(JSON.stringify({ type: 'authenticate', payload: { approvalCapable: true,
    token: generateToken({ sub: 'owner-fixture', userId: 'owner-fixture', scopes: ['chat', 'tools'], profile: 'agent' }, tokenSecret) } }));
  const until = Date.now() + 3000;
  while (!frames.some(frame => frame.type === 'authenticated')) {
    if (Date.now() > until) throw new Error('Android socket not authenticated');
    await new Promise(ok => setTimeout(ok, 10));
  }
  output({ ready: true, port: address.port, root });
  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line) as { action: string; classe?: 'confirmation' | 'irreversible' | 'argent'; id?: string; choix?: string; timeout?: string };
    if (command.action === 'close') break;
    if (command.timeout) process.env.CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS = command.timeout;
    if (command.action === 'confirm') {
      void ConfirmationService.getInstance().requestConfirmation({ operation: 'delete', filename: 'temoin.txt',
        toolName: 'delete_file', questionClass: command.classe ?? 'irreversible', forcePrompt: true }, 'file')
        .then(result => output({ result }));
    } else if (command.action === 'info') {
      void executeAskUserQuestion({ questions: [{ header: 'Couleur', question: 'Quelle couleur pour le témoin ?',
        options: [{ label: 'Bleu', description: 'Bleu clair' }, { label: 'Vert', description: 'Vert clair' }] }] })
        .then(result => output({ infoResult: result }));
    } else if (command.action === 'android') {
      socket.send(JSON.stringify({ type: 'confirmation_response', payload: { id: command.id, choix: command.choix } }));
    } else if (command.action === 'replay') socket.send(JSON.stringify({ type: 'questions_pending', payload: {} }));
  }
} finally {
  socket?.close();
  if (active) await stopServer(active);
  const deadline = Date.now() + 1000;
  while (socket && socket.readyState !== WebSocket.CLOSED && Date.now() < deadline) await new Promise(ok => setTimeout(ok, 5));
  if (active?.listening || socket && socket.readyState !== WebSocket.CLOSED) throw new Error('QA listeners still open');
  output({ closed: true, listening: active?.listening ?? false, wsClosed: socket?.readyState === WebSocket.CLOSED,
    storeMode: await stat(resolve('questions.json')).then(s => s.mode & 0o777, () => null) });
  process.chdir(repo);
  await rm(root, { recursive: true, force: true });
}
process.exit(0);
