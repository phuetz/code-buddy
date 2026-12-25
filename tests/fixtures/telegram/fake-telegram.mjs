/** Synthetic, loopback-only Telegram Bot API fixture. No external requests. */
import { createServer } from 'node:http';

function push(state, fields, { chatId = 4242, userId = 4242 } = {}) {
  const update = {
    update_id: state.nextId++,
    message: {
      message_id: state.nextId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: 'private', first_name: 'Fixture' },
      from: { id: userId, is_bot: false, first_name: 'Fixture' },
      ...fields,
    },
  };
  state.updates.push(update);
  for (const wake of [...state.waiters]) wake();
  return update;
}

export function pushTextMessage(state, options = {}) {
  return push(state, { text: options.text ?? 'Synthetic message' }, options);
}
export function pushPhotoMessage(state, options = {}) {
  return push(state, { caption: options.caption ?? '', photo: [{ file_id: 'photo', width: 1, height: 1, file_size: 4 }] }, options);
}
export function pushVoiceMessage(state, options = {}) {
  return push(state, { voice: { file_id: 'voice', duration: 1, mime_type: 'audio/ogg', file_size: 4 } }, options);
}

export async function listenFakeTelegram({ token, port = 0 }) {
  const state = { updates: [], outbound: [], journal: [], waiters: new Set(), nextId: 1 };
  const pending = new Set();
  const server = createServer(async (req, res) => {
    const send = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/_qa/outbound') return send({ outbound: state.outbound });
      if (url.pathname === '/_qa/log') return send({ journal: state.journal });
      if (url.pathname.startsWith(`/file/bot${token}/`)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from(url.pathname.endsWith('.ogg') ? 'OggS' : [0xff, 0xd8, 0xff, 0xd9]));
        return;
      }
      const prefix = `/bot${token}/`;
      if (!url.pathname.startsWith(prefix)) return send({ ok: false, description: 'Unauthorized fixture token' }, 401);
      const method = url.pathname.slice(prefix.length);
      state.journal.push({ apiMethod: method, path: `/bot<redacted-token>/${method}` });
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      let body = Object.fromEntries(url.searchParams);
      if (raw.length) {
        if (req.headers['content-type']?.includes('multipart/form-data')) {
          const form = await new Request('http://127.0.0.1', {
            method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body: raw,
          }).formData();
          body = Object.fromEntries([...form].map(([key, value]) => [key, typeof value === 'string' ? value : { name: value.name, size: value.size }]));
        } else body = JSON.parse(raw.toString('utf8'));
      }
      if (method === 'getMe') return send({ ok: true, result: { id: 123456, is_bot: true, first_name: 'Fixture', username: 'lisa_gk10_bot' } });
      if (method === 'getUpdates') {
        const offset = Number(body.offset ?? 0);
        state.updates = state.updates.filter(update => update.update_id >= offset);
        const available = () => state.updates.filter(update => update.update_id >= offset);
        if (!available().length && Number(body.timeout) > 0) {
          await new Promise(resolve => {
            let timer;
            const wake = () => {
              clearTimeout(timer);
              state.waiters.delete(wake);
              pending.delete(wake);
              res.removeListener('close', wake);
              resolve();
            };
            timer = setTimeout(wake, Math.min(Number(body.timeout), 30) * 1000);
            state.waiters.add(wake);
            pending.add(wake);
            res.once('close', wake);
          });
        }
        if (!res.destroyed) send({ ok: true, result: available() });
        return;
      }
      if (method === 'getFile') return send({ ok: true, result: {
        file_id: body.file_id, file_path: body.file_id === 'voice' ? 'fixture.ogg' : 'fixture.jpg', file_size: 4,
      } });
      if (['sendMessage', 'sendVoice', 'sendPhoto', 'answerCallbackQuery'].includes(method)) {
        state.outbound.push({ method, ...body });
        return send({ ok: true, result: method === 'answerCallbackQuery' ? true : {
          message_id: state.nextId++, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id), type: 'private' }, ...body,
        } });
      }
      if (method === 'sendWidget') {
        state.outbound.push({ method, ...body });
        return send({ ok: true, result: {
          message_id: state.nextId++, date: Math.floor(Date.now() / 1000), chat: { id: Number(body.chat_id), type: 'private' },
          widget: { html: body.html, chat_data: body.chat_data },
        } });
      }
      if (['editMessageWidgetData', 'answerWidgetQuery'].includes(method)) {
        state.outbound.push({ method, ...body });
        return send({ ok: true, result: true });
      }
      if (['deleteWebhook', 'setMyCommands', 'sendChatAction'].includes(method)) return send({ ok: true, result: true });
      return send({ ok: false, description: `Unsupported fixture method: ${method}` }, 404);
    } catch (error) {
      send({ ok: false, description: error instanceof Error ? error.message : 'Fixture request failed' }, 400);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    state,
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      for (const wake of [...pending]) wake();
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
