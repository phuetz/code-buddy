import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const fixture = fileURLToPath(new URL('./fixtures/quit-with-journal.mts', import.meta.url));
const tsx = pathToFileURL(fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url))).href;
let root: string;
let journal: string;
let lock: NodeJS.Timeout | undefined;

/** This process holds the journal lock and shows that it is alive, as a busy voice service would. */
async function holdLock() {
  await writeFile(`${journal}.lock`, '');
  lock = setInterval(() => { void utimes(`${journal}.lock`, new Date(), new Date()); }, 1_000);
}

async function releaseLock() {
  clearInterval(lock);
  await unlink(`${journal}.lock`);
}

async function cowork(...args: string[]) {
  const child = spawn(process.execPath, ['--import', tsx, fixture, ...args], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env, HOME: root, USERPROFILE: root,
      CODEBUDDY_CONVERSATION_HISTORY_PATH: journal, CODEBUDDY_CONVERSATION_CHANNEL_ID: '42',
      CODEBUDDY_SENSORY_ALERT_TOKEN: 'test', CODEBUDDY_PREFETCH: 'false',
    },
  });
  let output = '';
  child.stdout.on('data', (data) => { output += String(data); });
  const [code] = await once(child, 'close');
  return { code, output };
}

const turns = async () => (await readFile(journal, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  .map((line) => (JSON.parse(line) as { content: string }).content);
const copies = () => readdir(`${journal}.pending`).catch(() => [] as string[]);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cowork-quit-journal-'));
  journal = join(root, 'conversations', 'lisa.jsonl');
  await mkdir(join(root, 'conversations'));
});

afterEach(async () => {
  clearInterval(lock);
  await rm(root, { recursive: true, force: true });
});

it('leaves while the journal is locked, and writes the turn once at the next start', async () => {
  await holdLock();
  const left = await cowork('quit', 'à ne pas perdre');
  expect(left.code).toBe(0);
  expect(await turns()).toEqual([]);
  expect(await copies()).toHaveLength(1);

  await releaseLock();
  await cowork('resume');
  expect(await turns()).toEqual(['à ne pas perdre']);
  expect(await copies()).toEqual([]);
  await cowork('resume');
  expect(await turns()).toEqual(['à ne pas perdre']);
}, 90_000);

it('waits for the journal and says so when a turn cannot be kept aside', async () => {
  await writeFile(`${journal}.pending`, 'not a directory');
  await holdLock();
  const leaving = cowork('quit', 'à ne pas perdre');
  setTimeout(() => { void releaseLock(); }, 12_000);
  const { code, output } = await leaving;
  expect(code).toBe(0);
  expect(output).toMatch(/TOLD .*enregistr/);
  expect(await turns()).toEqual(['à ne pas perdre']);
}, 90_000);

it('writes at once when the journal is free, even if the messaging service never answers', async () => {
  const { code } = await cowork('quit', 'déjà écrit');
  expect(code).toBe(0);
  expect(await turns()).toEqual(['déjà écrit']);
  expect(await copies()).toEqual([]);
}, 90_000);

it('recovers concurrent first turns and a late answer from the previous configuration', async () => {
  await holdLock();
  expect((await cowork('concurrent', 'A')).code).toBe(0);
  expect(await copies()).toHaveLength(4);
  await releaseLock();
  expect((await cowork('resume')).code).toBe(0);
  expect((await turns()).sort()).toEqual(['A', 'B', 'C', 'D']);
  expect(await copies()).toEqual([]);
}, 90_000);
