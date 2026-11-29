import { BmpStore } from '../../../src/server/bmp/store.js';
import type { BmpIdentity } from '../../../src/server/bmp/auth.js';
const [directory, id] = process.argv.slice(2);
if (!directory || !id) throw new Error('Missing test arguments');
const identity: BmpIdentity = {
  iss: 'codebuddy-bmp',
  aud: 'buddy-mobile',
  sub: 'synthetic',
  tenantId: 'test',
  deviceId: 'test',
  jti: 'bbb',
  scopes: ['bmp:conversation'],
  iat: 1,
  exp: 9999999999,
};
const store = new BmpStore(directory);
let account = store.load(identity);
const add = () => {
  account.conversations[id] = { id, cursor: 0, events: [], messages: {} };
};
add();
process.on('message', (message) => {
  if (message === 'exit') {
    process.disconnect();
    return;
  }
  if (message === 'retry') {
    account = store.load(identity);
    add();
  }
  try {
    store.save(identity, account);
    process.send?.('saved');
  } catch {
    process.send?.('refused');
  }
});
process.send?.('ready');
