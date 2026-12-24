import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NodeManager } from '../../src/nodes/index.js';
import { NodeStore } from '../../src/nodes/node-store.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let root: string;
let storeFile: string;

beforeEach(() => {
  root = makeTmpDir('nodes-store-review-');
  storeFile = path.join(root, 'nodes.json');
});

afterEach(() => {
  if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
});

it('preserves a pairing across instances without declaring a connected transport', () => {
  const first = new NodeManager(undefined, new NodeStore(storeFile));
  const request = first.requestPairing('linux', 'fixture');
  const second = new NodeManager(undefined, new NodeStore(storeFile));
  const node = second.approvePairing(request.code);
  const third = new NodeManager(undefined, new NodeStore(storeFile));

  expect(third.getPendingPairings()).toEqual([]);
  expect(third.listNodes({ status: 'online' })).toEqual([]);
  expect(third.listNodes({ status: 'offline' }).map(entry => entry.id)).toEqual([node.id]);
});

it('resumes transactions after the process holding the write lock exits', async () => {
  const ready = path.join(root, 'held');
  const holder = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const fs = require('node:fs');
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    fs.writeFileSync(process.argv[2], 'held');
    setInterval(() => {}, 1000);
  `, `${storeFile}.lock`, ready], { stdio: 'ignore' });
  const finished = once(holder, 'exit');

  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
    holder.kill('SIGKILL');
    await finished;

    const manager = new NodeManager(undefined, new NodeStore(storeFile));
    const request = manager.requestPairing('linux', 'after-crash');
    expect(new NodeStore(storeFile).read().pendingPairings.get(request.code)?.name).toBe('after-crash');
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill();
    await finished;
  }
});

it('refuses to write while an older format leaves an ownerless lock directory', () => {
  mkdirSync(`${storeFile}.lock`);
  const manager = new NodeManager(undefined, new NodeStore(storeFile));

  expect(() => manager.requestPairing('linux', 'fixture')).toThrow('legacy nodes.json.lock directory');
  expect(existsSync(storeFile)).toBe(false);
});
