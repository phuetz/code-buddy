import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QuestionHub } from '../../src/server/questions/question-hub.js';
import { createAlexaQuestionsRouter } from '../../src/server/routes/alexa-questions.js';
import { confirmationClass } from '../../src/server/websocket/shared-question-bridge.js';

const KEY = 'fixture-hmac-only-no-real-credentials';
let root: string;
let hub: QuestionHub;
let app: express.Express;
let server: Server;
let url: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'alexa-question-route-'));
  await writeFile(path.join(root, 'hmac-fixture'), KEY, { mode: 0o600 });
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE', path.join(root, 'hmac-fixture'));
  hub = new QuestionHub(path.join(root, 'questions.json'));
  app = express();
  app.use('/questions', createAlexaQuestionsRouter(hub));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  url = `http://127.0.0.1:${address.port}/questions/reponse`;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await hub.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const publish = (classe: 'confirmation' | 'argent' = 'confirmation') => hub.publish({ texte: 'Changer le témoin ?',
  classe, choix: [{ id: 'yes', texte: 'Confirmer' }, { id: 'no', texte: 'Refuser' }], expiresAt: Date.now() + 30000 });
async function post(body: string, mode: 'valid' | 'missing' | 'wrong' | 'old' = 'valid') {
  const stamp = String(Math.floor(Date.now() / 1000) - (mode === 'old' ? 301 : 0));
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (mode !== 'missing') {
    headers['X-Lisa-Horodatage'] = stamp;
    headers['X-Lisa-Signature'] = mode === 'wrong' ? '0'.repeat(64)
      : createHmac('sha256', KEY).update(`${stamp}.${body}`).digest('hex');
  }
  const res = await fetch(url, { method: 'POST', headers, body });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
describe('route HMAC de réponse Alexa', () => {
  it('refuse signature absente/fausse/périmée sans consommer la question', async () => {
    const q = await publish();
    const body = JSON.stringify({ question: q.id, choix: 'yes', mode: 'toucher' });
    for (const mode of ['missing', 'wrong', 'old'] as const) expect((await post(body, mode)).status).toBe(401);
    expect((await hub.listPending()).length).toBe(1);
    expect((await post(body)).body).toEqual({ status: 'accepted' });
    expect((await post(body)).body).toEqual({ status: 'already_answered' });
  });
  it('refuse voix sensible, argent tactile, classe injectée et identifiant inconnu', async () => {
    const q = await publish();
    const answer = { question: q.id, choix: 'yes', mode: 'voix' };
    expect((await post(JSON.stringify(answer))).body.status).toBe('voice_forbidden');
    expect((await post(JSON.stringify({ ...answer, classe: 'info' }))).status).toBe(400);
    expect((await post(JSON.stringify({ ...answer, question: 'inconnue' }))).status).toBe(404);
    const money = await publish('argent');
    expect((await post(JSON.stringify({ ...answer, question: money.id, mode: 'toucher' }))).body.status).toBe('money_forbidden');
  });
  it('refuse les corps invalides et la mémoire indisponible', async () => {
    expect((await post('{')).status).toBe(400);
    expect((await post('[]')).status).toBe(400);
    vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE', path.join(root, 'absent'));
    expect((await post('{}')).status).toBe(503);
  });
  it('garde les outils non classés et les achats sur le téléphone', () => {
    expect(confirmationClass({ operation: 'bash', filename: 'outil inconnu' })).toBe('argent');
    expect(confirmationClass({ operation: 'payment', filename: 'témoin', questionClass: 'confirmation' })).toBe('argent');
    expect(confirmationClass({ operation: 'delete', filename: 'témoin', toolName: 'delete_file', riskLevel: 'critical' })).toBe('irreversible');
  });
});
