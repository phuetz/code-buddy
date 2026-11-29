// Optional QA preload: no headers, credentials, message text or responses.
// The isolated desktop runner may also save the exact outgoing screenshot,
// separately from the structural JSON trace. Use only synthetic test screens.
import { appendFileSync, writeFileSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { createHash } from 'node:crypto';

const destination = process.env.CODEBUDDY_QA_VISION_TRACE;
if (destination) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    if (typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body);
        if (Array.isArray(body.messages)) {
          const images = body.messages.flatMap(message => Array.isArray(message.content)
            ? message.content.filter(part => part.type === 'image_url').map(part => {
              const url = String(part.image_url?.url ?? '');
              const sha256 = createHash('sha256').update(url).digest('hex');
              const image = { type: part.type, bytes: url.length, sha256 };
              const data = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+=*)$/.exec(url);
              if (process.env.CODEBUDDY_QA_VISION_IMAGES === '1' && data) {
                image.file = `${basename(destination, '.ndjson')}-${sha256.slice(0, 16)}.${data[1]}`;
                writeFileSync(join(dirname(destination), image.file), Buffer.from(data[2], 'base64'), { mode: 0o600 });
              }
              return image;
            }) : []);
          const desktopSchemas = (body.tools ?? []).filter(tool => tool.function?.name === 'computer_control').map(tool => ({
            name: tool.function.name, actions: tool.function.parameters?.properties?.action?.enum,
            fields: Object.keys(tool.function.parameters?.properties ?? {}),
            required: tool.function.parameters?.required,
            alternatives: tool.function.parameters?.anyOf?.length
              ?? tool.function.parameters?.allOf?.[0]?.anyOf?.length ?? 0,
            expectationAlternatives: tool.function.parameters?.properties?.expect?.anyOf?.length ?? 0,
            schemaSha256: createHash('sha256').update(JSON.stringify(tool.function.parameters ?? {})).digest('hex'),
          }));
          appendFileSync(destination, JSON.stringify({ at: new Date().toISOString(), model: body.model, effort: body.reasoning_effort ?? body.reasoning ?? body.think ?? null, temperature: body.temperature ?? body.options?.temperature ?? null, maxTokens: body.max_tokens ?? body.options?.num_predict ?? null, roles: body.messages.map(m => m.role), images, desktopSchemas }) + '\n', { mode: 0o600 });
        }
      } catch { /* Observation must not change the request. */ }
    }
    const response = await originalFetch.call(this, input, init);
    // Read only usage/model fields, never response text or credentials. Cloning
    // preserves the caller's streaming body and timing.
    if (typeof init?.body === 'string') {
      void response.clone().text().then(raw => {
        let records;
        if (raw.startsWith('data:') || raw.includes('\ndata:')) {
          records = raw.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
        } else {
          try { JSON.parse(raw); records = [raw]; }
          catch { records = raw.split('\n').filter(Boolean); }
        }
        for (const record of records) {
          try {
            const body = JSON.parse(record);
            if (body.usage) appendFileSync(destination, JSON.stringify({ at: new Date().toISOString(), type: 'usage', model: body.model, usage: body.usage }) + '\n', { mode: 0o600 });
            else if (body.done && typeof body.eval_count === 'number') appendFileSync(destination, JSON.stringify({ at: new Date().toISOString(), type: 'usage', model: body.model, usage: { prompt_tokens: body.prompt_eval_count, completion_tokens: body.eval_count }, source: 'ollama-native' }) + '\n', { mode: 0o600 });
          } catch { /* SSE terminal marker or a non-JSON response. */ }
        }
      }).catch(() => {});
    }
    return response;
  };
}
