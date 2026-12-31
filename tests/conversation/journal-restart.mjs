// Run each side in a separate process, without a shared in-memory projection.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { CrossChannelConversationBridge } from '../../src/conversation/cross-channel-bridge.ts';

const [, , historyPath, fault] = process.argv;
const bridge = new CrossChannelConversationBridge({
  historyPath, conversationId: 'test', enabled: true, persist: true,
  target: { channel: 'telegram', channelId: '42' }, coworkEnabled: true,
  mirrorCowork: false, maxEvents: 20,
});
if (fault === 'compact' || fault === 'clear' || fault === 'retry') {
  const lock = historyPath + '.lock';
  const replaceLock = () => {
    fs.renameSync(lock, lock + '.old');
    fs.mkdirSync(lock);
    fs.writeFileSync(lock + '/successor', '');
  };
  const input = { role: 'user', content: 'X', channel: 'telegram', channelId: '42', externalId: 'X' };
  const initial = fault === 'retry' ? JSON.stringify({
    ...input, origin: 'channel', conversationId: 'test', id: 'old', timestamp: new Date().toISOString(), awaitingRetry: true,
  }) + '\n' : ' '.repeat(33000) + '\n';
  fs.writeFileSync(historyPath, initial);
  bridge.config.maxHistoryBytes = 32768;
  bridge.prepareToClose();
  let ok;
  if (fault === 'compact' || fault === 'retry') {
    const chmod = fsp.chmod;
    fsp.chmod = async (file, mode) => {
      if (file.startsWith(historyPath + '.tmp.')) replaceLock();
      return chmod(file, mode);
    };
    syncBuiltinESMExports();
    ok = fault === 'retry' ? await bridge.recordChannelTurnDurably(input)
      : await bridge.recordCoworkTurn({ role: 'user', content: 'X' }, { sessionId: 's', messageId: 'X' });
  } else {
    fs.mkdirSync(historyPath + '.pending');
    fs.writeFileSync(historyPath + '.pending/copy.json', '{}');
    const list = fs.readdirSync;
    fs.readdirSync = (dir, ...args) => {
      if (dir === historyPath + '.pending') replaceLock();
      return list(dir, ...args);
    };
    syncBuiltinESMExports();
    ok = await bridge.clearHistory().then(() => true, () => false);
    fs.readdirSync = list;
  }
  console.log(JSON.stringify({ ok, copies: fs.readdirSync(historyPath + '.pending').length,
    successor: fs.existsSync(lock + '/successor'), intact: fs.readFileSync(historyPath, 'utf8').startsWith(initial) }));
} else if (fault) {
  const append = fsp.appendFile;
  const unlink = fs.unlinkSync;
  const full = () => Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' });
  let first = true;
  fsp.appendFile = async (file, data, options) => {
    if (file !== historyPath || !first) return append(file, data, options);
    first = false;
    if (fault === 'before') throw full();
    if (fault === 'middle') {
      await append(file, data.slice(0, 17), options);
      throw full();
    }
    if (fault === 'newline') return append(file, data.slice(0, -1), options);
    await append(file, data, options);
    if (fault === 'after') throw full();
  };
  if (fault === 'unlink') {
    bridge.prepareToClose();
    fs.unlinkSync = file => {
      if (String(file).endsWith('.json')) throw full();
      unlink(file);
    };
  }
  syncBuiltinESMExports();
  for (const content of ['A', 'B']) {
    const ok = await bridge.recordCoworkTurn({ role: 'user', content }, { sessionId: 's', messageId: content });
    if (content === 'A') console.log(JSON.stringify({ ok, copies: fs.existsSync(historyPath + '.pending')
      ? fs.readdirSync(historyPath + '.pending').length : 0 }));
  }
} else {
  await bridge.flushJournal();
  const lines = fs.readFileSync(historyPath, 'utf8').split('\n').slice(0, -1);
  const contents = lines.flatMap(line => {
    try { return [JSON.parse(line).content]; } catch { return []; }
  });
  console.log(JSON.stringify(contents.sort()));
}
