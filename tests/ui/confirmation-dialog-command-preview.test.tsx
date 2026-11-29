import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import ConfirmationDialog from '../../src/ui/components/ConfirmationDialog.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 30));

async function renderDialog(operation: string, filename: string, content: string): Promise<string> {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  let output = '';
  stdout.on('data', chunk => { output += chunk.toString(); });
  const view = render(
    <ConfirmationDialog operation={operation} filename={filename} onReject={vi.fn()} onConfirm={vi.fn()} content={content} />,
    { stdin: stdin as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false },
  );
  try {
    await tick();
    return output;
  } finally {
    view.unmount();
  }
}

describe('ConfirmationDialog content preview (essai réel 21/11, point 3)', () => {
  it('shows a shell command preview without the diff placeholder « No changes detected. »', async () => {
    const output = await renderDialog(
      'Run command outside the workspace sandbox (streaming)',
      'npm --version',
      'Command: npm --version\nWorking directory: /workspace/demo',
    );
    expect(output).toContain('Command: npm --version');
    expect(output).toContain('Working directory: /workspace/demo');
    expect(output).not.toContain('No changes detected.');
  });

  it('shows a single-line command preview without the diff placeholder', async () => {
    const output = await renderDialog('Run command', 'npm --version', 'Command: npm --version');
    expect(output).toContain('Command: npm --version');
    expect(output).not.toContain('No changes detected.');
  });

  it('still renders a real unified diff for a file edit', async () => {
    const output = await renderDialog(
      'Edit',
      'calc.js',
      'Updated calc.js with 1 addition and 1 removal\n--- a/calc.js\n+++ b/calc.js\n@@ -1,1 +1,1 @@\n-const total = 1;\n+const total = 2;',
    );
    expect(output).toContain('const total = 2;');
    expect(output).not.toContain('No changes detected.');
  });

  it('names a pending edit « Proposed change to » once, never « Updated » (C1)', async () => {
    const output = await renderDialog(
      'Edit file',
      'calc.js',
      'Proposed change to calc.js with 1 addition and 1 removal\n--- a/calc.js\n+++ b/calc.js\n@@ -1,1 +1,1 @@\n-const total = 1;\n+const total = 2;',
    );
    const frame = output.slice(output.lastIndexOf('Requesting user confirmation'));
    expect(frame.match(/Proposed change to calc\.js/g)).toHaveLength(1);
    expect(frame).not.toContain('Updated');
    expect(frame).toContain('const total = 2;');
  });
});

it('reflows a pending diff when the same terminal grows from 80 to 160 columns', async () => {
  vi.stubEnv('CODEBUDDY_INK_AUDIT', '1');
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 30 });
  let output = '';
  stdout.on('data', chunk => { output += chunk; });
  const line = 'abcdefghij'.repeat(10) + ' FIN';
  const view = render(<ConfirmationDialog operation="Edit" filename="test.txt" onReject={vi.fn()} onConfirm={vi.fn()}
    content={'@@ -1 +1 @@\n-old\n+' + line} />, {
    stdin: stdin as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream, debug: true, patchConsole: false,
  });
  try {
    await tick();
    expect(output).not.toContain(line);
    stdout.columns = 160;
    stdout.emit('resize');
    await vi.waitFor(() => expect(output).toContain(line));
  } finally { view.unmount(); vi.unstubAllEnvs(); }
});
