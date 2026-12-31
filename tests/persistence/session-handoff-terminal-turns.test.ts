import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeHandoffSession } from '../../src/persistence/session-handoff.js';
import { decryptSessionContent } from '../../src/persistence/session-content.js';

const dirs: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-turns-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const turn = (role: string, text: string) => ({ role, text });
const v1 = [turn('user', 'question'), turn('assistant', 'answer')];
const input = (turns: typeof v1) => ({ source: 'cowork' as const, sourceId: 'abc', turns });
const texts = (file: string) => {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const messages = data.encrypted ? decryptSessionContent(data.messages) : data.messages;
  return messages.map((m: { content: string }) => m.content);
};
function addTerminalTurn(file: string): void {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.messages.push({ type: 'user', content: 'typed in the terminal', timestamp: new Date().toISOString() });
  fs.writeFileSync(file, JSON.stringify(data));
}

describe('handoff never overwrites turns added in the terminal', () => {
  it('updates the same copy when the terminal added nothing, even if Cowork rewrote a turn', async () => {
    const dir = tmp();
    const first = await writeHandoffSession(input(v1), { dir });
    const second = await writeHandoffSession(input([turn('user', 'question edited'), turn('assistant', 'other')]), { dir });
    expect(second.id).toBe(first.id);
    expect(texts(second.path)).toEqual(['question edited', 'other']);
  });

  it('keeps a continued copy and writes the new Cowork version under a stable other id', async () => {
    const dir = tmp();
    const first = await writeHandoffSession(input(v1), { dir });
    addTerminalTurn(first.path);
    const kept = fs.readFileSync(first.path, 'utf8');

    const second = await writeHandoffSession(input([...v1, turn('user', 'more in cowork')]), { dir });
    expect(second.id).not.toBe(first.id);
    expect(second.keptTerminalCopy).toBe(first.id);
    expect(second.command).toContain(second.id);
    expect(fs.readFileSync(first.path, 'utf8')).toBe(kept);
    expect(texts(second.path)).toContain('more in cowork');

    const third = await writeHandoffSession(input([...v1, turn('user', 'more in cowork'), turn('assistant', 'again')]), { dir });
    expect(third.id).toBe(second.id);
    expect(fs.readFileSync(first.path, 'utf8')).toBe(kept);
  });

  it('compares the decrypted turns of an encrypted copy, and never replaces an unreadable file', async () => {
    vi.stubEnv('SESSION_ENCRYPTION', 'true');
    const dir = tmp();
    const first = await writeHandoffSession(input(v1), { dir });
    expect((await writeHandoffSession(input(v1), { dir })).id).toBe(first.id);
    fs.writeFileSync(first.path, '{ damaged');
    const second = await writeHandoffSession(input(v1), { dir });
    expect(second.id).not.toBe(first.id);
    expect(fs.readFileSync(first.path, 'utf8')).toBe('{ damaged');
  });
});
