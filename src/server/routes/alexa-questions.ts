import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express, { Router } from 'express';
import { getSharedQuestionHub } from '../questions/runtime.js';
import type { QuestionHub } from '../questions/question-hub.js';

/** Receiver forwards the original signed bytes. No JWT, path or class chosen by caller. */
export function createAlexaQuestionsRouter(hub?: QuestionHub): Router {
  const router = Router();
  let minute = 0;
  let count = 0;
  router.post('/reponse', express.raw({ type: 'application/json', limit: 4096 }), async (req, res) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
      res.status(403).json({ status: 'local_only' }); return;
    }
    const body: unknown = req.body;
    const stamp = req.get('X-Lisa-Horodatage') ?? '';
    const signature = req.get('X-Lisa-Signature') ?? '';
    if (!Buffer.isBuffer(body) || !stamp || !/^[a-f0-9]{64}$/i.test(signature)
      || !Number.isFinite(Number(stamp)) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) {
      res.status(401).json({ status: 'signature_invalid' }); return;
    }
    try {
      const secret = (await readFile(process.env.CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE
        ?? path.join(os.homedir(), '.local/share/lisa-entree-alexa/secret'), 'utf8')).trim();
      if (!secret) throw new Error('Missing secret');
      const expected = createHmac('sha256', secret).update(stamp).update('.').update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
        res.status(401).json({ status: 'signature_invalid' }); return;
      }
      const currentMinute = Math.floor(Date.now() / 60_000);
      if (minute !== currentMinute) { minute = currentMinute; count = 0; }
      if (++count > 60) { res.status(429).json({ status: 'rate_limited' }); return; }
      let data: Record<string, unknown>;
      try { data = JSON.parse(body.toString('utf8')) as Record<string, unknown>; }
      catch { res.status(400).json({ status: 'invalid_request' }); return; }
      if (!data || Object.keys(data).sort().join(',') !== 'choix,mode,question'
        || typeof data.question !== 'string' || typeof data.choix !== 'string'
        || !['toucher', 'voix'].includes(String(data.mode))) {
        res.status(400).json({ status: 'invalid_request' }); return;
      }
      const result = await (hub ?? getSharedQuestionHub()).answer(data.question, data.choix,
        data.mode === 'toucher' ? 'alexa-touch' : 'alexa-voice');
      const status = result.status;
      res.status(status === 'accepted' ? 200 : ['money_forbidden', 'voice_forbidden'].includes(status) ? 403
        : status === 'unknown' ? 404 : 409).json({ status });
    } catch { res.status(503).json({ status: 'unavailable' }); }
  });
  return router;
}
