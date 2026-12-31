import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

function probe(body: string) {
  const script = `
    import assert from 'node:assert/strict';
    import React from 'react';
    import { PassThrough } from 'node:stream';
    import { render, Text } from 'ink';
    import { useTerminalInput } from './src/hooks/use-terminal-input.ts';
    import { useEnhancedInput } from './src/hooks/use-enhanced-input.ts';
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
    stdout.on('data', chunk => process.stdout.write(chunk));
    let editor;
    function App() {
      editor = useEnhancedInput({ multiline: true });
      useTerminalInput((text, key) => {
        if (text === 'quit-now') process.exit(0);
        editor.handleInput(text, key);
      });
      return React.createElement(Text, null, editor.displayInput);
    }
    const tick = () => new Promise(resolve => setTimeout(resolve, 35));
    const app = render(React.createElement(App), { stdin, stdout, patchConsole: false });
    await tick();
    ${body}
    app.unmount();
  `;
  return execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, CODEBUDDY_INK_AUDIT: '1' }, encoding: 'utf8', timeout: 15000,
  });
}

it('restores terminal paste mode exactly once on process.exit', () => {
  const output = probe("stdin.write('quit-now'); await tick();");
  expect(output.split('\x1b[?2004h')).toHaveLength(2);
  expect(output.split('\x1b[?2004l')).toHaveLength(2);
});

it('keeps identical pastes at the beginning distinct even outside batched input', () => {
  probe(`
    const block = Array.from({length: 8}, (_, i) => 'row-' + i + '-content').join('\\n');
    const paste = () => editor.handleInput(block, { paste: true });
    paste(); await tick();
    const first = '[Pasted text #1 +8 lines]';
    const second = '[Pasted text #2 +8 lines]';
    assert.equal(editor.displayInput, first);
    editor.setCursorPosition(0); await tick();
    paste(); await tick();
    assert.equal(editor.input, block + block);
    assert.equal(editor.displayInput, second + first);
    assert.equal(editor.displayCursor, second.length);
  `);
});

it('removes burst backspaces in reverse search and ignores control input', () => {
  probe(`
    stdin.write('\\x12'); await tick(); stdin.write('a🚀b'); await tick();
    stdin.write('\\x7f\\x7f'); await tick();
    assert.ok(editor.reverseSearchPrompt.includes("a':"));
    const previous = editor.reverseSearchPrompt;
    stdin.write('\\x01\\x02'); await tick();
    assert.equal(editor.reverseSearchPrompt, previous);
  `);
});
