import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { HeadlessLiveEvents } from '../../src/cli/headless-live-events.js';
import type { CodeBuddyToolCall } from '../../src/codebuddy/client.js';

describe('écriture progressive headless', () => {
  it('attend la vidange du flux et garde les appels dans l’ordre', async () => {
    const chunks: string[] = [];
    const releases: Array<(error?: Error | null) => void> = [];
    const stream = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        releases.push(callback);
      },
    });
    const writer = new HeadlessLiveEvents(stream);
    const call = (id: string): CodeBuddyToolCall => ({
      id, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: `${id}.txt` }) },
    });
    const pending = writer.observe({ type: 'tool_calls_ready', toolCalls: [call('one'), call('two')] });
    expect(chunks).toHaveLength(1);
    expect(stream.writableNeedDrain).toBe(true);
    releases.shift()!();
    await new Promise(resolve => setImmediate(resolve));
    expect(chunks).toHaveLength(2);
    releases.shift()!();
    await pending;
    expect(chunks.map(chunk => JSON.parse(chunk).tool_call_id)).toEqual(['one', 'two']);
    stream.end();
  });

  it('apparie un résultat refusé même sans événement de départ', async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(String(chunk)); callback(); } });
    const writer = new HeadlessLiveEvents(stream);
    await writer.observe({
      type: 'tool_result',
      toolCall: { id: 'denied', type: 'function', function: { name: 'create_file', arguments: '{"path":"x"}' } },
      toolResult: { success: false, error: 'Permission denied' },
    });
    expect(chunks.map(chunk => JSON.parse(chunk))).toEqual([
      { type: 'tool_use', tool: 'create_file', input: { path: 'x' }, tool_call_id: 'denied' },
      { type: 'tool_result', tool: 'create_file', output: 'Permission denied', success: false, tool_call_id: 'denied' },
    ]);
    stream.end();
  });

  it('apparie un résultat recopié avec l’appel annoncé dans la même réponse', async () => {
    const chunks: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, callback) { chunks.push(String(chunk)); callback(); } });
    const writer = new HeadlessLiveEvents(stream);
    for (const path of ['one', 'two']) {
      const call: CodeBuddyToolCall = {
        id: 'call_0', type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path }) },
      };
      await writer.observe({ type: 'tool_calls_ready', toolCalls: [call] });
      await writer.observe({
        type: 'tool_result', toolCall: { ...call }, toolResult: { success: true, output: path },
      });
    }
    expect(chunks.map(chunk => JSON.parse(chunk))).toEqual([
      { type: 'tool_use', tool: 'view_file', input: { path: 'one' }, tool_call_id: 'call_0' },
      { type: 'tool_result', tool: 'view_file', output: 'one', success: true, tool_call_id: 'call_0' },
      { type: 'tool_use', tool: 'view_file', input: { path: 'two' }, tool_call_id: 'call_0' },
      { type: 'tool_result', tool: 'view_file', output: 'two', success: true, tool_call_id: 'call_0' },
    ]);
    stream.end();
  });

  it('ne traite pas une erreur de sortie comme une écriture réussie', async () => {
    const stream = new Writable({ write(_chunk, _encoding, callback) { callback(new Error('stdout fermé')); } });
    const writer = new HeadlessLiveEvents(stream);
    await expect(writer.start('session', 'fixture')).rejects.toThrow('stdout fermé');
    expect(writer.outputError?.message).toBe('stdout fermé');
  });
});
