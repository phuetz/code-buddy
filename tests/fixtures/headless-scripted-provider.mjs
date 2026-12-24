// Respond at the provider boundary. The CLI, agent loop and tools run normally.
const actions = JSON.parse(process.env.CB_TEST_TOOL_ACTIONS ?? '[]');
const answer = process.env.CB_TEST_REPLY;
let round = 0;

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.url !== 'https://offline.invalid/v1/chat/completions' || request.method !== 'POST') {
    throw new Error(`Offline fixture refused: ${request.method} ${request.url}`);
  }
  const body = await request.json();
  const action = actions[round++];
  const message = { role: 'assistant', content: action ? null : answer };
  if (action) {
    message.tool_calls = [{
      type: 'function',
      id: `fixture-${round}`,
      function: { name: action.name, arguments: JSON.stringify(action.input) },
    }];
  }

  const finish_reason = action ? 'tool_calls' : 'stop';
  const completion = {
    id: 'chatcmpl-fixture',
    model: body.model,
    usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
  };
  if (!body.stream) {
    return Response.json({
      ...completion,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason }],
    });
  }

  const delta = action
    ? { ...message, tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })) }
    : message;
  const chunk = { ...completion, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  });
};
