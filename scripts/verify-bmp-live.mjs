#!/usr/bin/env node
// Real CLI + /ws + configured local model. Tokens and signing keys never enter the trace.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdirSync, createWriteStream, openSync, writeSync, closeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';

const qa = resolve(process.env.BMP_LIVE_QA ?? '_qa/bmp-live');
const home = join(qa, 'home');
const model = process.env.BMP_LIVE_MODEL;
if (!model) throw new Error('Set BMP_LIVE_MODEL to an installed local model <= 4B');
mkdirSync(home, { recursive: true, mode: 0o700 });
mkdirSync(join(qa, 'tmp'), { recursive: true, mode: 0o700 });
const reservation = createServer();
reservation.listen(0, '127.0.0.1');
await once(reservation, 'listening');
const port = reservation.address().port;
await new Promise((resolveClose) => reservation.close(resolveClose));
const secret = randomBytes(48).toString('hex');
const legacySecret = randomBytes(48).toString('hex');
const log = createWriteStream(join(qa, 'buddy-server.log'), { flags: 'wx', mode: 0o600 });
const child = spawn(
  process.execPath,
  ['--import', 'tsx', 'src/index.ts', 'server', '--port', String(port)],
  {
    cwd: process.cwd(),
    detached: true,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: join(qa, 'tmp'),
      NODE_ENV: 'development',
      NO_COLOR: '1',
      CODEBUDDY_BMP: 'true',
      CODEBUDDY_BMP_JWT_SECRET: secret,
      JWT_SECRET: legacySecret,
      CODEBUDDY_PROVIDER: 'ollama',
      OLLAMA_HOST: process.env.BMP_LIVE_OLLAMA ?? 'http://127.0.0.1:11434',
      GROK_MODEL: model,
      CODEBUDDY_PROVIDER_FALLBACK: 'false',
      DO_NOT_TRACK: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }
);
child.stdout.pipe(log);
child.stderr.pipe(log);
let exited = false;
child.on('exit', () => {
  exited = true;
});
const transcript = openSync(join(qa, 'ws-transcript.log'), 'wx', 0o600);
const trace = (message, data) => {
  const line = `${new Date().toISOString()} ${message}${data ? ' ' + JSON.stringify(data) : ''}\n`;
  writeSync(transcript, line);
  process.stdout.write(line);
};
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const clients = [];
function token(sub) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'codebuddy-bmp',
    aud: 'buddy-mobile',
    sub,
    tenantId: 'live-test',
    deviceId: 'node-client',
    jti: `live-${sub}`,
    scopes: ['bmp:conversation'],
    iat: now,
    exp: now + 300,
  };
  const data = [{ alg: 'HS256', typ: 'JWT' }, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
}
async function client(sub) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  clients.push(ws);
  const frames = [];
  ws.on('message', (bytes) => {
    const frame = JSON.parse(bytes.toString());
    frames.push(frame);
    trace(`${sub} S→C`, frame);
  });
  await once(ws, 'open');
  let seq = 0;
  function send(type, payload) {
    const requestId = `${sub}-${++seq}`;
    trace(`${sub} C→S`, {
      type,
      requestId,
      payload: type === 'authenticate' ? { token: '[OMIS]' } : payload,
    });
    ws.send(JSON.stringify({ type, id: `evt-${requestId}`, requestId, payload }));
  }
  async function wait(type, after = 0, timeout = 120000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const frame = frames.slice(after).find((frame) => frame.type === type);
      if (frame) return frame;
      if (exited) throw new Error('CLI exited before expected frame');
      await delay(20);
    }
    throw new Error(`Timeout waiting for ${type}`);
  }
  send('authenticate', { token: token(sub) });
  await wait('authenticated');
  send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] });
  await wait('bmp.ready');
  return { ws, frames, send, wait };
}
const base = { version: '1.0', appId: 'buddy-mobile' };
try {
  trace('CLI démarrée', {
    pid: child.pid,
    port,
    home,
    model,
    hostOption: 'absente : défaut produit',
  });
  let ready = false;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (exited) throw new Error('CLI exited during startup; see buddy-server.log');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      /* Server may still be booting. */
    }
    await delay(500);
  }
  if (!ready) throw new Error('CLI health timeout');
  trace('HTTP santé', { status: 200, address: '127.0.0.1' });
  const alice = await client('alice');
  alice.send('bmp.capabilities.set', {
    ...base,
    catalogVersion: '1.0',
    capabilities: ['text.stream', 'camera.photo'],
  });
  await alice.wait('bmp.capabilities.accepted');
  alice.send('bmp.conversation.open', base);
  const opened = await alice.wait('bmp.conversation.opened');
  const conversationId = opened.payload.conversationId;
  const message = {
    ...base,
    conversationId,
    clientMessageId: 'live-msg-1',
    purpose: 'conversation',
    parts: [
      {
        type: 'text',
        text: 'Compte de un à huit en français, un mot par nombre. Réponds uniquement avec les huit nombres.',
      },
    ],
  };
  alice.send('bmp.message.create', message);
  const accepted = await alice.wait('bmp.message.accepted');
  await alice.wait('bmp.response.completed');
  const deltas = alice.frames.filter(
    (frame) => frame.type === 'bmp.response.text.delta' && frame.payload.text
  );
  if (deltas.length < 2) throw new Error('Less than two provider fragments');
  const beforeDuplicate = alice.frames.length;
  alice.send('bmp.message.create', message);
  const duplicate = await alice.wait('bmp.message.accepted', beforeDuplicate);
  if (!duplicate.payload.duplicate || duplicate.payload.messageId !== accepted.payload.messageId)
    throw new Error('Deduplication failed');
  const beforeCancel = alice.frames.length;
  alice.send('bmp.message.create', {
    ...message,
    clientMessageId: 'live-msg-2',
    parts: [{ type: 'text', text: 'Écris une liste de cent animaux avec une phrase pour chacun.' }],
  });
  const started = await alice.wait('bmp.response.started', beforeCancel);
  await alice.wait('bmp.response.text.delta', beforeCancel);
  alice.send('bmp.response.cancel', {
    ...base,
    conversationId,
    responseId: started.payload.responseId,
  });
  await alice.wait('bmp.response.cancelled', beforeCancel);
  const afterCancel = alice.frames.length;
  await delay(300);
  if (alice.frames.slice(afterCancel).some((frame) => frame.type === 'bmp.response.text.delta'))
    throw new Error('Late delta after cancellation');
  const bob = await client('bob');
  bob.send('bmp.conversation.open', { ...base, conversationId });
  if ((await bob.wait('bmp.error')).payload.code !== 'OBJECT_NOT_FOUND')
    throw new Error('Cross-user ACL failed');
  alice.ws.close();
  await once(alice.ws, 'close');
  const resumed = await client('alice');
  const beforeReplay = resumed.frames.length;
  resumed.send('bmp.conversation.subscribe', { ...base, conversationId, cursor: 0 });
  await resumed.wait('bmp.conversation.subscribed', beforeReplay);
  if (!resumed.frames.slice(beforeReplay).some((frame) => frame.type === 'bmp.response.completed'))
    throw new Error('Replay failed');
  resumed.send('bmp.future', base);
  if ((await resumed.wait('bmp.error')).payload.code !== 'UNKNOWN_TYPE')
    throw new Error('Unknown message accepted');
  trace('RÉSULTAT', {
    fragments: deltas.length,
    duplicate: true,
    isolation: true,
    replay: true,
    cancellation: true,
    provider: 'Ollama réel',
    tools: 0,
  });
} finally {
  for (const ws of clients) ws.terminate();
  if (!exited) {
    process.kill(-child.pid, 'SIGTERM');
    for (let i = 0; i < 100 && !exited; i++) await delay(100);
  }
  if (!exited) {
    process.kill(-child.pid, 'SIGKILL');
    await once(child, 'exit');
  }
  log.end();
  trace('CLI arrêtée', { pid: child.pid, exitCode: child.exitCode, signal: child.signalCode });
  let portClosed = false;
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`);
  } catch {
    portClosed = true;
  }
  trace(portClosed ? 'Port fermé après arrêt' : 'ERREUR : serveur répond encore');
  if (!portClosed) process.exitCode = 1;
  closeSync(transcript);
}
