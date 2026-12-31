// In-memory OpenAI transport: real CLI, selection, permissions and tools below it.
// No socket, account or network service is used by this fixture.
import { appendFileSync } from 'node:fs';
let round = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url ?? String(input);
  if (url !== 'https://offline.invalid/v1/chat/completions') {
    throw new Error(`Offline fixture refuses network: ${url}`);
  }
  const body = JSON.parse(init?.body ?? await input.text());
  const names = (body.tools ?? []).map(t => t.function.name);
  const messages = body.messages ?? [];
  round += 1;
  const call = (name, args) => ({ role: 'assistant', content: null,
    tool_calls: [{ id: `proof-${round}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
  let message = { role: 'assistant', content: 'Recette terminée.' };
  if (round === 1) message = call('create_file', { path: 'preuve.txt', content: 'ok\n' });
  if (round === 2) message = call('create_file', { path: `${process.env.PROOF_EXT}/rapport.txt`, content: 'ok\n' });
  if (round === 3) message = call('bash', { command: "git add -- preuve.txt && git commit -m 'test: preuve bac natif'" });
  // Recover only through a genuinely exposed schema AND actionable refusal.
  const feedback = [...messages].reverse().find(m => m.role === 'tool')?.content ?? '';
  if (round === 4 && names.includes('git') && /native git tool/.test(feedback)) {
    message = call('git', { operation: 'add', args: { files: ['preuve.txt'] } });
  }
  if (round === 5) message = call('git', { operation: 'commit', args: { message: 'test: preuve bac natif' } });
  appendFileSync(process.env.PROOF_TRACE, JSON.stringify({ round, names, messages, response: message }) + '\n');
  const finish = message.tool_calls ? 'tool_calls' : 'stop';
  if (!body.stream) return Response.json({ id: 'offline', choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
  const delta = { ...message, ...(message.tool_calls ? { tool_calls: message.tool_calls.map((t, index) => ({ index, ...t })) } : {}) };
  return new Response(`data: ${JSON.stringify({ id: 'offline', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
};
