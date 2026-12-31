// Isolate the simulated process table and timeout from Vitest and the next reader.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
const [, , historyPath, owner, initial, platform] = process.argv;
if (platform) Object.defineProperty(process, 'platform', { value: platform });
const noProc = owner === 'host-no-proc';
const pid = 123456789;
const read = fs.readFileSync;
fs.readFileSync = (file, ...args) => {
  if (noProc && file === '/proc/' + process.pid + '/stat') throw new Error('inaccessible');
  if (file !== '/proc/' + pid + '/stat') return read(file, ...args);
  if (owner === 'unknown') throw new Error('inaccessible');
  return pid + ' (test) S ' + '0 '.repeat(18) + (owner === 'reused' || owner === 'other-live' ? '18' : '17');
};
const readlink = fs.readlinkSync;
fs.readlinkSync = (file, ...args) => {
  if (file !== '/proc/self/ns/pid') return readlink(file, ...args);
  if (owner.endsWith('unreadable') || noProc) throw new Error('inaccessible');
  return 'pid:[41]';
};
syncBuiltinESMExports();
const { CrossChannelConversationBridge } = await import('../../src/conversation/cross-channel-bridge.ts');
const { logger } = await import('../../src/utils/logger.ts');
const { processOwnerState, currentProcessStart } = await import('../../src/utils/file-lock.ts');
const { SpecStore } = await import('../../src/spec/spec-store.ts');

const open = () => new CrossChannelConversationBridge({
  historyPath, conversationId: 'test', enabled: true, persist: true,
  target: { channel: 'telegram', channelId: '42' }, coworkEnabled: true, mirrorCowork: false, maxEvents: 20,
});
const record = (bridge, content) => bridge.recordCoworkTurn({ role: 'user', content }, { sessionId: 's', messageId: content });
if (initial === 'present') await record(open(), 'A');

const lock = historyPath + '.lock';
const space = owner.startsWith('other-') ? 'ns-42-' :
  owner.startsWith('local-') || owner === 'unreadable' ? 'ns-41-' : '';
const start = owner.startsWith('host-') ? 'local-123.4' : space + 'linux-17';
const marker = owner === 'foreign' ? 'notes' : pid + '_' + start + '_' + randomUUID();
fs.mkdirSync(lock);
fs.writeFileSync(join(lock, marker), '');
const kill = process.kill;
process.kill = (id, signal) => {
  if (id !== pid || signal !== 0) return kill(id, signal);
  if (owner.endsWith('live')) return true;
  const missing = owner.endsWith('dead') || owner === 'unreadable' || owner.startsWith('host-');
  throw Object.assign(new Error(), { code: missing ? 'ESRCH' : 'EPERM' });
};
syncBuiltinESMExports();
const warnings = [];
logger.warn = message => warnings.push(message);
const state = owner === 'foreign' ? 'unknown' : processOwnerState(pid, start);
const store = new SpecStore(historyPath + '.project');
const project = store.createProject('fixture');
const story = store.addStory(project.id, { title: 'fixture', acceptanceCriteria: ['ok'] });
store.approveStory(project.id, story.id, 'Reviewer');
const selected = store.startStory(project.id, story.id, { runId: 'old', ownerPid: pid, ownerStart: start });
let refusal;
try { store.reserveStoryRun(selected, 'new'); } catch (error) { refusal = error.message; }
const lineage = store.getStory(project.id, story.id).lineage;
const reader = open();
reader.history();
const seen = reader.history().map(turn => turn.content);
const opening = warnings.splice(0);
let clock = Date.now();
Date.now = () => clock += 31000;
const ok = await record(reader, 'B');
const kept = fs.existsSync(join(lock, marker));
if (kept) fs.renameSync(lock, lock + '.saved'); // operator has stopped the other writer
console.log(JSON.stringify({ state, seen, opening, ok, kept, warnings, lineage, refusal, currentProcessStart }));
