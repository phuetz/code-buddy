import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractRealEntries, reviveMemory } from '../../src/memory/memory-reviver.js';

describe('session-end memory revival only removes empty entries', () => {
  let root: string;
  const agentFile = () => path.join(root, '.codebuddy', 'agent-memory', 'alice', 'MEMORY.md');
  const globalFile = () => path.join(root, '.codebuddy', 'CODEBUDDY_MEMORY.md');
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'reviver-keep-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const kept = [
    '# Alice\r\n\r\nWritten by hand, keep me.\r\n\r\n',
    '## Notes projet\r\n\r\nUse pnpm.\r\n\r\n',
    '## 2026-12-25 session\r\n```md\r\n## empty heading inside a fence\r\n## done\r\n```\r\n',
  ];

  it('keeps every other byte, removing the empty and "done" blocks', () => {
    const latin1 = Buffer.concat([Buffer.from('## Accents\nlatin1: '), Buffer.from([0xe9, 0x0a])]);
    write(agentFile(), Buffer.concat([
      Buffer.from(kept[0]! + '## 2026-01-01\r\n\r\ndone\r\n\r\n' + kept[1]! + '## Nothing here\r\n\r\n' + kept[2]!),
      latin1,
    ]));
    reviveMemory({ workDir: root });
    expect(fs.readFileSync(agentFile()).equals(Buffer.concat([Buffer.from(kept.join('')), latin1]))).toBe(true);
  });

  it('does not write at all when there is nothing to remove', () => {
    write(agentFile(), kept.join(''));
    reviveMemory({ workDir: root });
    const snapshot = () => [agentFile(), globalFile(), path.join(root, '.codebuddy', 'memory', 'memory_summary.md')]
      .map((file) => (fs.existsSync(file) ? fs.statSync(file).ino : 0));
    const before = snapshot();
    expect(fs.readFileSync(agentFile(), 'utf8')).toBe(kept.join(''));
    reviveMemory({ workDir: root });
    expect(snapshot()).toEqual(before);
  });

  it('adds to the global file without rewriting what it holds', () => {
    const start = '# Mine\n\n## Custom\n\n\n- by hand\n';
    write(globalFile(), start);
    write(agentFile(), '## 2026-09-03\nRun it with $& and $1 kept.\n');
    reviveMemory({ workDir: root });
    expect(fs.readFileSync(globalFile(), 'utf8')).toBe(
      '# Mine\n\n## Custom\n- [alice · 2026-09-03] Run it with $& and $1 kept.\n\n\n- by hand\n');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('leaves an unreadable global file alone', () => {
    write(globalFile(), 'precious\n');
    write(agentFile(), '## 2026-09-03\nfact\n');
    fs.chmodSync(globalFile(), 0o000);
    try {
      reviveMemory({ workDir: root });
    } finally {
      fs.chmodSync(globalFile(), 0o600);
    }
    expect(fs.readFileSync(globalFile(), 'utf8')).toBe('precious\n');
  });
});

describe('entries under a heading of several words', () => {
  it('reads them, and nothing from inside a code block', () => {
    expect(extractRealEntries('## Notes projet\r\n\r\nUse pnpm.\r\n## 2026-12-25 session\n```\n## done\n```\n')).toEqual([
      { date: 'Notes projet', text: 'Use pnpm.' },
      { date: '2026-12-25 session', text: '```\n## done\n```' },
    ]);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('leaves a summary it cannot read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-summary-'));
    const summary = path.join(dir, '.codebuddy', 'memory', 'memory_summary.md');
    fs.mkdirSync(path.dirname(summary), { recursive: true });
    fs.writeFileSync(summary, 'kept by hand');
    fs.chmodSync(summary, 0o000);
    try {
      expect(reviveMemory({ workDir: dir }).summaryWritten).toBe(false);
      fs.chmodSync(summary, 0o600);
      expect(fs.readFileSync(summary, 'utf8')).toBe('kept by hand');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
