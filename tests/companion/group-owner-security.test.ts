import { describe, expect, it } from 'vitest';
import { resolveCompanionIdentity } from '../../src/companion/companion-identity.js';

describe('Telegram group ownership', () => {
  it.each([
    { allowedUsers: ['-10042'], env: {} },
    { allowedUsers: [], env: { CODEBUDDY_SENSORY_ALERT_CHAT: '-10042' } },
    { allowedUsers: ['@owner'], env: {} },
  ])('does not grant owner from a room or a username: %j', (config) => {
    expect(resolveCompanionIdentity({ channel: 'telegram', chatId: '-10042', senderId: '202', senderUsername: 'owner', ...config }).role).toBe('guest');
  });
  it('recognizes the configured numeric sender in a group', () => {
    expect(resolveCompanionIdentity({ channel: 'telegram', chatId: '-10042', senderId: '101', allowedUsers: ['101'], env: {} }).role).toBe('owner');
  });
  it('honours an explicit group flag even for a nonstandard chat id', () => {
    const options = { channel: 'telegram', chatId: '42', senderId: '202', isGroup: true, allowedUsers: ['42'], env: {} };
    expect(resolveCompanionIdentity(options).role).toBe('guest');
  });
  it('never grants ownership from a username, including in a private chat', () => {
    expect(resolveCompanionIdentity({ channel: 'telegram', chatId: '202', senderId: '202', senderUsername: 'owner', allowedUsers: ['@owner'], env: {} }).role).toBe('guest');
  });
});
