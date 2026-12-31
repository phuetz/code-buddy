import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { QuestionHub } from '../../src/server/questions/question-hub.js';

const folders: string[] = [];
const hubs: QuestionHub[] = [];
async function hubWithOwner(owner: string): Promise<QuestionHub> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'question-owner-'));
  folders.push(dir);
  const file = path.join(dir, 'questions.json');
  await writeFile(`${file}.owner`, owner);
  const hub = new QuestionHub(file);
  hubs.push(hub);
  return hub;
}
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('question hub ownership after an abrupt stop', () => {
  it('takes over the lock of a process that no longer runs', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const hub = await hubWithOwner(String(dead));
    await expect(hub.listPending()).resolves.toEqual([]);
  });

  it.each([['a running process', String(process.pid)], ['a lock still being written', '']])(
    'leaves the lock of %s alone', async (_label, owner) => {
      const hub = await hubWithOwner(owner);
      await expect(hub.listPending()).rejects.toThrow('EEXIST');
    });
});
