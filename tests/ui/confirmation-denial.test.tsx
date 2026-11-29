import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import ConfirmationDialog from '../../src/ui/components/ConfirmationDialog.js';

const tick = () => new Promise(resolve => setTimeout(resolve, 30));
function dialog() {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 });
  let output = ''; stdout.on('data', chunk => { output += chunk.toString(); });
  const onReject = vi.fn(); const onConfirm = vi.fn();
  const view = render(<ConfirmationDialog operation="Edit" filename="calc.js" onReject={onReject} onConfirm={onConfirm} />, {
    stdin: stdin as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  return { stdin, onReject, onConfirm, view, output: () => output };
}

describe('deny with a reason at the actual Ink prompt', () => {
  it('accepts /deny <reason> directly and does not approve the tool', async () => {
    const d = dialog();
    try {
      await tick(); d.stdin.write('/deny Garde mes modifications'); await tick(); d.stdin.write('\r'); await tick();
      expect(d.onReject).toHaveBeenCalledWith('Garde mes modifications');
      expect(d.onConfirm).not.toHaveBeenCalled();
    } finally { d.view.unmount(); }
  });

  it('Escape leaves feedback entry without submitting or approving it', async () => {
    const d = dialog();
    try {
      await tick();
      for (let i = 0; i < 3; i++) { d.stdin.write('\u001b[B'); await tick(); }
      d.stdin.write('\r'); await tick(); d.stdin.write('reason'); await tick();
      const start = d.output().length;
      d.stdin.write('\u001b'); await new Promise(resolve => setTimeout(resolve, 100));
      expect(d.output().slice(start)).toContain('Yes');
      expect(d.onConfirm).not.toHaveBeenCalled(); expect(d.onReject).not.toHaveBeenCalled();
    } finally { d.view.unmount(); }
  });
});

it.each(['1', '2', '3', '4'])('selects the displayed choice %s immediately', async digit => {
  vi.stubEnv('CODEBUDDY_INK_AUDIT', '1');
  const d = dialog();
  try {
    await tick(); d.stdin.write(digit); await tick();
    if (digit === '1' || digit === '2') expect(d.onConfirm).toHaveBeenCalledWith(digit === '2');
    else if (digit === '3') expect(d.onReject).toHaveBeenCalledOnce();
    else {
      expect(d.onConfirm).not.toHaveBeenCalled();
      d.stdin.write('123 motif'); await tick();
      expect(d.output()).toContain('123 motif');
      d.stdin.write('\r'); await tick();
      expect(d.onReject).toHaveBeenCalledWith('123 motif');
    }
  } finally { d.view.unmount(); vi.unstubAllEnvs(); }
});
