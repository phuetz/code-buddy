import React from 'react';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { describe, expect, it, vi } from 'vitest';
import { SessionResumePicker } from '../../src/ui/components/SessionResumePicker.js';
import type { ResumableSessionRow } from '../../src/commands/handlers/resume-handler.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

const rows: ResumableSessionRow[] = ['aaaa1111', 'bbbb2222', 'cccc3333'].map((id, i) => ({
  id,
  shortId: id,
  title: `Conversation ${i + 1}`,
  lastAccessedAt: new Date(2026, 10, 22, 9, i),
  turns: i + 1,
  messageCount: 2 * (i + 1),
  workingDirectory: '/tmp/p',
}));

function picker(columns: number) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 30 });
  let output = '';
  stdout.on('data', (chunk) => { output += chunk.toString(); });
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  const view = render(<SessionResumePicker rows={rows} onSelect={onSelect} onCancel={onCancel} />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
    exitOnCtrlC: false,
  });
  return { stdin, onSelect, onCancel, view, output: () => output };
}

describe('SessionResumePicker', () => {
  it('affiche date, titre et tours, et reprend la ligne choisie aux flèches avec Entrée', async () => {
    const p = picker(100);
    try {
      await tick();
      expect(p.output()).toContain('Reprendre une session — ↑/↓ choisir, Entrée reprendre, Échap annuler');
      expect(p.output()).toContain('2026-11-22 09:01');
      expect(p.output()).toContain('Conversation 2');
      expect(p.output()).toContain('2 tours');
      p.stdin.write('\u001b[B'); await tick();
      p.stdin.write('\u001b[B'); await tick();
      p.stdin.write('\u001b[A'); await tick();
      p.stdin.write('\r'); await tick();
      expect(p.onSelect).toHaveBeenCalledWith('bbbb2222');
      expect(p.onCancel).not.toHaveBeenCalled();
    } finally { p.view.unmount(); }
  });

  it('boucle en haut de la liste et annule avec Échap sans reprendre', async () => {
    const p = picker(80);
    try {
      await tick();
      p.stdin.write('\u001b[A'); await tick();
      p.stdin.write('\r'); await tick();
      expect(p.onSelect).toHaveBeenCalledWith('cccc3333');
      p.stdin.write('\u001b'); await new Promise((resolve) => setTimeout(resolve, 100));
      expect(p.onCancel).toHaveBeenCalledTimes(1);
      expect(p.onSelect).toHaveBeenCalledTimes(1);
    } finally { p.view.unmount(); }
  });
});
