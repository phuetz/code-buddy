// Offline transport fixture: the CLI, agent loop, permissions and tools are real.
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

let round = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url ?? String(input);
  if (url !== 'https://offline.invalid/v1/chat/completions') {
    throw new Error(`Offline fixture refused: ${url}`);
  }
  const body = JSON.parse(init?.body ?? await input.text());
  round += 1;
  const release = process.env.CB_STREAM_FIRST_RELEASE;
  if (round === 1 && release) {
    while (!existsSync(release)) await delay(20);
  }
  if (round > 1) await delay(1800);

  const toolRounds = process.env.CB_STREAM_REPEAT_TOOL_ID === 'true' ? 2 : 1;
  const isToolRound = round <= toolRounds;
  const releaseFinal = process.env.CB_STREAM_FINAL_RELEASE;
  if (!isToolRound && releaseFinal) {
    while (!existsSync(releaseFinal)) await delay(20);
  }
  const args = JSON.stringify({ path: round === 1 ? 'result.json' : 'result-2.json', content: '{"fixture":true}\n' });
  // Split arguments: the first tool_calls event can precede complete JSON.
  const deltas = isToolRound
    ? [
      { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture-call', type: 'function', function: { name: 'create_file', arguments: args.slice(0, 12) } }] },
      { tool_calls: [{ index: 0, function: { arguments: args.slice(12) } }] },
    ]
    : [{ role: 'assistant', content: 'Fixture completed.' }];
  appendFileSync(process.env.CB_STREAM_TRACE, JSON.stringify({
    round,
    respondedAtEpochMs: Date.now(),
    exposedTools: (body.tools ?? []).map(tool => tool.function.name),
    toolResults: (body.messages ?? []).filter(message => message.role === 'tool').length,
  }) + '\n');
  const events = deltas.map((delta, index) => `data: ${JSON.stringify({
    id: 'fixture', model: body.model,
    choices: [{ index: 0, delta, finish_reason: index === deltas.length - 1 ? (isToolRound ? 'tool_calls' : 'stop') : null }],
    usage: { prompt_tokens: 20, completion_tokens: 5 },
  })}\n\n`).join('');
  return new Response(events + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
};
