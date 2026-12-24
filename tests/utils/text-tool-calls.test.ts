import { describe, expect, it } from 'vitest';
import { extractTextToolCalls } from '../../src/utils/text-tool-calls.js';

const OFFERED = ['view_file', 'create_file', 'bash', 'mcp__notes__add'];
const view = '{"name":"view_file","arguments":{"path":"a.ts"}}';
const viewCall = { name: 'view_file', arguments: { path: 'a.ts' } };

describe('extractTextToolCalls', () => {
  it.each([
    ['tagged call', `<tool_call>\n${view}\n</tool_call>`],
    ['tag left open at the end', `<tool_call>${view}`],
    ['bare object', view],
    ['parameters key', '{"name":"view_file","parameters":{"path":"a.ts"}}'],
    ['arguments as a JSON string', '{"name":"view_file","arguments":"{\\"path\\":\\"a.ts\\"}"}'],
    ['commentary', 'commentary to=view_file {"path":"a.ts"}'],
    ['commentary with control tokens', '<|channel|>commentary to=functions.view_file <|constrain|>json<|message|>{"path":"a.ts"}<|call|>'],
    ['direct name', 'view_file {"path":"a.ts"}'],
    ['after closed reasoning', `<think>Je dois lire {"name":"bash"}.</think>\n${view}`],
    ['tag in capitals', `<TOOL_CALL>${view}</TOOL_CALL>`],
    ['after two reasoning blocks', `<think>Un.</think>\n<reasoning>Deux.</reasoning>${view}`],
    ['after a Harmony analysis', '<|channel|>analysis<|message|>Je vérifie {"name":"bash"}.<|end|><|start|>assistant<|channel|>commentary to=functions.view_file <|constrain|>json<|message|>{"path":"a.ts"}<|call|>'],
  ])('reads a %s', (_label, text) => {
    expect(extractTextToolCalls(text, OFFERED)).toEqual([viewCall]);
  });

  it('keeps nested arguments, braces and quotes in strings whole', () => {
    const args = { path: 'a.json', content: '{"a":{"b":"}"}} \\ "fin"', meta: { deep: { list: [{ x: 1 }] } } };
    for (const text of [
      `<tool_call>${JSON.stringify({ name: 'create_file', arguments: args })}</tool_call>`,
      `create_file ${JSON.stringify(args)}`,
      `commentary to=create_file ${JSON.stringify(args)}`,
    ]) expect(extractTextToolCalls(text, OFFERED)).toEqual([{ name: 'create_file', arguments: args }]);
  });

  it.each([
    ['tag without arguments', '<tool_call>{"name":"get_todo_list"}</tool_call>'],
    ['empty string', '{"name":"get_todo_list","arguments":""}'],
    ['null', '{"name":"get_todo_list","arguments":null}'],
  ])('reads a call without argument: %s', (_label, text) => {
    expect(extractTextToolCalls(text, [...OFFERED, 'get_todo_list'])).toEqual([{ name: 'get_todo_list', arguments: {} }]);
  });

  it('reads several calls in order', () => {
    const second = '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>';
    expect(extractTextToolCalls(`<tool_call>${view}</tool_call>\n${second}`, OFFERED).map(call => call.name)).toEqual(['view_file', 'bash']);
  });

  it.each([
    ['prose before', `Voici un exemple :\n<tool_call>${view}</tool_call>`],
    ['prose after', `<tool_call>${view}</tool_call>\nC'est le format attendu.`],
    ['fenced block', `\`\`\`json\n${view}\n\`\`\``],
    ['fenced tagged call', `\`\`\`\n<tool_call>${view}</tool_call>\n\`\`\``],
    ['inline code', `\`${view}\``],
    ['quote', `> ${view}`],
    ['direct name in a sentence', 'Utilise bash {"command":"rm -rf build"}'],
    ['call inside unfinished reasoning', `<think>${view}`],
    ['call only in closed reasoning', `<think>${view}</think>Rien à faire.`],
    ['tool not offered', '{"name":"delete_all","arguments":{}}'],
    ['one tool of two not offered', `${view}\n{"name":"delete_all","arguments":{}}`],
    ['truncated JSON', '<tool_call>{"name":"create_file","arguments":{"path":"a","content":"x'],
    ['ordinary JSON answer', '{"name":"view_file","version":"1.0.0"}'],
    ['ordinary JSON with arguments and other keys', '{"name":"view_file","arguments":{},"description":"doc"}'],
    ['arguments that are not an object', '{"name":"view_file","arguments":["a.ts"]}'],
    ['business JSON with only a name', '{"name":"view_file"}'],
    ['business JSON with a name and an id', '{"id":"1","name":"view_file","type":"function"}'],
    ['call inside a Harmony analysis only', `<|channel|>analysis<|message|>${view}<|end|>`],
    ['Harmony analysis then an answer', `<|channel|>analysis<|message|>x<|end|><|start|>assistant<|channel|>final<|message|>Bonjour`],
    ['nothing', ''],
  ])('never runs: %s', (_label, text) => {
    expect(extractTextToolCalls(text, OFFERED)).toEqual([]);
  });
});
