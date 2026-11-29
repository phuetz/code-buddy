import { createServer } from 'node:http';
import { appendFile, mkdir, readFile, writeFile, stat, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = process.env.CODEBUDDY_ALEXA_WORKTREE || process.cwd();
await mkdir(join(repo, '_qa'), { recursive: true });
const root = await mkdtemp(join(repo, '_qa/alexa-live-'));
process.chdir(root);
const inbox = resolve('boite.jsonl');
const state = resolve('boite-state.json');
const output = resolve('result.json');
const responses = resolve('reponses.jsonl');
const modelCalls: Array<{ provenance: boolean; inputChars: number }> = [];
const sends: Array<{ chat: string; text: string }> = [];
const fake = createServer(async (req, res) => {
  let data = '';
  for await (const part of req) data += part;
  const body = JSON.parse(data || '{}');
  res.setHeader('Content-Type', 'application/json');
  if (req.url?.endsWith('/chat/completions')) {
    const user = body.messages?.filter((m: { role: string }) => m.role === 'user').at(-1)?.content || '';
    modelCalls.push({ provenance: String(user).includes('Message dicté à Alexa'), inputChars: String(user).length });
    res.end(JSON.stringify({ id: 'fixture-completion', object: 'chat.completion', choices: [
      { index: 0, message: { role: 'assistant', content: 'Une promenade au parc serait agréable.' }, finish_reason: 'stop' },
    ], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
  } else if (req.url === '/botfixture-token/sendMessage') {
    sends.push({ chat: body.chat_id, text: body.text });
    res.end(JSON.stringify({ ok: true, result: { message_id: sends.length } }));
  } else { res.statusCode = 404; res.end('{}'); }
});
await new Promise<void>(ok => fake.listen(0, '127.0.0.1', ok));
const address = fake.address();
if (!address || typeof address === 'string') throw new Error('No fake port');
const fakeBase = `http://127.0.0.1:${address.port}`;
Object.assign(process.env, {
  CODEBUDDY_ALEXA_INBOX: 'true', CODEBUDDY_ALEXA_INBOX_PATH: inbox,
  CODEBUDDY_ALEXA_RESPONSES: 'false', CODEBUDDY_ALEXA_RESPONSES_PATH: responses,
  CODEBUDDY_ALEXA_INBOX_STATE: state, CODEBUDDY_ALEXA_INBOX_POLL_MS: '250',
  CODEBUDDY_ALEXA_INBOX_REPLY_CHANNEL: 'telegram', CODEBUDDY_SENSORY_SPEAK_ACT: 'false',
  CODEBUDDY_SENSORY_SPEAK_MODEL: 'fixture-model', CODEBUDDY_SENSORY_SPEAK_BASE_URL: `${fakeBase}/v1`,
  CODEBUDDY_SENSORY_ALERT_CHAT: 'fixture-owner', CODEBUDDY_SENSORY_ALERT_TOKEN: 'fixture-token',
  TELEGRAM_API_BASE: fakeBase, CODEBUDDY_SEMANTIC_GATE: 'false', CODEBUDDY_PREFETCH: 'false',
  CODEBUDDY_COOKING_TIMERS: 'false', CODEBUDDY_LISA_SELFIE: 'false',
  CODEBUDDY_CONVERSATION_HISTORY_PATH: resolve('dialogue.jsonl'),
});
const row = (id: string) => JSON.stringify({ recu: '2026-11-07T15:00:00+0100',
  requete: id, texte: 'Peux-tu proposer une promenade pour cet après-midi ?',
  source: 'alexa:lisa-maison', locale: 'fr-FR', lu: false }) + '\n';
await writeFile(inbox, row('old-fixture'), { mode: 0o600 });
let server: import('node:http').Server | undefined;
const { startServer, stopServer } = await import(pathToFileURL(join(repo, 'src/server/index.ts')).href);
const { getLogger } = await import(pathToFileURL(join(repo, 'src/utils/logger.ts')).href);
const waitFor = async (condition: () => boolean) => {
  const until = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > until) throw new Error('Live fixture timed out');
    await new Promise(ok => setTimeout(ok, 50));
  }
};
let optOut;
try {
  process.env.CODEBUDDY_ALEXA_INBOX = 'false';
  ({ server } = await startServer({ host: '127.0.0.1', port: 0, websocketEnabled: false }));
  await appendFile(inbox, row('disabled-fixture'));
  await new Promise(ok => setTimeout(ok, 600));
  optOut = { calls: modelCalls.length, sends: sends.length, stateCreated: await stat(state).then(() => true, () => false) };
  if (optOut.calls || optOut.sends || optOut.stateCreated) throw new Error('Opt-out changed behavior');
  await stopServer(server); server = undefined;
  process.env.CODEBUDDY_ALEXA_INBOX = 'true';
  ({ server } = await startServer({ host: '127.0.0.1', port: 0, websocketEnabled: false }));
  const baseline = sends.length;
  await appendFile(inbox, row('fresh-fixture'));
  await waitFor(() => sends.length === 1);
  if (await stat(responses).then(() => true, () => false)) throw new Error('Terminal opt-out wrote a file');
  await stopServer(server); server = undefined;
  process.env.CODEBUDDY_ALEXA_RESPONSES = 'true';
  ({ server } = await startServer({ host: '127.0.0.1', port: 0, websocketEnabled: false }));
  await appendFile(inbox, row('terminal-fixture'));
  await waitFor(() => sends.length === 2);
  const prepared = await readFile(responses, 'utf8');
  if (JSON.parse(prepared.trim())['terminal-fixture']?.texte !== 'Une promenade au parc serait agréable.') throw new Error('Prepared response absent');
  await stopServer(server); server = undefined;
  ({ server } = await startServer({ host: '127.0.0.1', port: 0, websocketEnabled: false }));
  await appendFile(inbox, row('terminal-fixture'));
  await new Promise(ok => setTimeout(ok, 600));
  if (await readFile(responses, 'utf8') !== prepared) throw new Error('Duplicate changed snapshot');
  const logged = JSON.stringify(getLogger().getHistory());
  const result = {
    prepared: JSON.parse(prepared.trim()), terminalOptOutCreatedFile: false,
    optOut, baselineSends: baseline, modelCalls, sends, afterRestartSends: sends.length,
    dictatedTextInLogs: logged.includes('Peux-tu proposer une promenade'),
    state: JSON.parse(await readFile(state, 'utf8')),
    appAddress: server.address(), simulatedNetworkOnly: true,
  };
  await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  if (baseline !== 0 || sends.length !== 2 || !modelCalls.some(c => c.provenance) || result.dictatedTextInLogs) {
    throw new Error('Live fixture assertion failed');
  }
  console.log(JSON.stringify(result));
} finally {
  if (server) await stopServer(server);
  fake.closeAllConnections();
  await new Promise<void>((ok, fail) => fake.close(error => error ? fail(error) : ok()));
  if (server?.listening || fake.listening) throw new Error('Fixture listener still open');
  const result = JSON.parse(await readFile(output, 'utf8'));
  result.listenersClosed = true;
  if (process.env.CODEBUDDY_ALEXA_QA_RESULT) await writeFile(process.env.CODEBUDDY_ALEXA_QA_RESULT, JSON.stringify(result, null, 2) + '\n');
  await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  process.chdir(repo);
  await rm(root, { recursive: true, force: true });
}
// The app imports unrelated process-wide caches/timers. All fixture listeners are closed above.
process.exit(0);
