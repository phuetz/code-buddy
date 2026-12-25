import { TelegramChannel } from '../../../src/channels/telegram/client.js';
import { ChannelManager, getDMPairing, resetDMPairing } from '../../../src/channels/core.js';
import { getGroupSecurity, resetGroupSecurity } from '../../../src/channels/group-security.js';
import { resolveCompanionIdentity } from '../../../src/companion/companion-identity.js';

// Synthetic bot identity: connect() learns it through a stubbed getMe, exactly as
// in production, so the native mention gate is exercised (no network call).
const BOT = { id: 900001, is_bot: true, first_name: 'Fixture', username: 'fixture_gk10_bot' };
const MENTION = `@${BOT.username}`;
const fetchCalls: string[] = [];
globalThis.fetch = (async (url: RequestInfo | URL) => {
  const method = String(url).split('/').pop() ?? '';
  fetchCalls.push(method);
  return new Response(JSON.stringify({ ok: true, result: method === 'getMe' ? BOT : true }));
}) as typeof fetch;

type Case = {
  name: string;
  allowedUsers: readonly string[];
  sender: number;
  text: string;
  mode?: 'active' | 'inactive';
  paired?: boolean;
  replyToBot?: boolean;
};
const cases: readonly Case[] = [
  { name: 'inconnu_liste_vide', allowedUsers: [], sender: 202, text: `${MENTION} Bonjour` },
  { name: 'pseudo_usurpe', allowedUsers: ['@owner'], sender: 202, text: `${MENTION} Bonjour` },
  { name: 'inconnu_reponse_au_bot', allowedUsers: ['101'], sender: 202, text: 'Bonjour', replyToBot: true },
  { name: 'proprietaire_groupe_inactif', allowedUsers: ['101'], sender: 101, text: `${MENTION} Bonjour`, mode: 'inactive' },
  { name: 'proprietaire_groupe_actif_sans_mention', allowedUsers: ['101'], sender: 101, text: 'Bonjour', mode: 'active' },
  { name: 'proprietaire_sans_mention', allowedUsers: ['101'], sender: 101, text: 'Bonjour' },
  { name: 'proprietaire_alias_devine', allowedUsers: ['101'], sender: 101, text: '@buddy Bonjour' },
  { name: 'proprietaire_mention_reelle', allowedUsers: ['101'], sender: 101, text: `${MENTION} Bonjour` },
  { name: 'proprietaire_reponse_au_bot', allowedUsers: ['101'], sender: 101, text: 'Bonjour', replyToBot: true },
  { name: 'expediteur_appaire_mention_reelle', allowedUsers: [], sender: 303, paired: true, text: `${MENTION} Bonjour` },
];
const chat = { id: -10042, type: 'supergroup' as const };
const results = [];
for (const c of cases) {
  resetDMPairing(); resetGroupSecurity();
  const pairing = getDMPairing({ enabled: true, pairingChannels: ['telegram'] });
  if (c.paired) await pairing.approveDirectly('telegram', String(c.sender));
  if (c.mode) getGroupSecurity().addGroup({ groupId: String(chat.id), channelType: 'telegram', activationMode: c.mode });
  const manager = new ChannelManager();
  const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:synthetic-fixture', webhookUrl: 'http://127.0.0.1/fixture', allowedUsers: [...c.allowedUsers], enhancedCommands: false });
  const inbound: string[] = [];
  const sent: string[] = [];
  channel.send = async (message) => { sent.push(message.content); return { success: true, timestamp: new Date() }; };
  manager.onMessage(async message => {
    inbound.push(resolveCompanionIdentity({ channel: 'telegram', chatId: message.channel.id, isGroup: message.channel.isGroup, senderId: message.sender.id, senderUsername: message.sender.username, allowedUsers: [...c.allowedUsers], env: {} }).role);
  });
  manager.registerChannel(channel);
  try {
    await channel.connect();
    const replyTo = c.replyToBot ? { reply_to_message: { message_id: 1, date: 1, chat, from: BOT, text: 'Je continue ?' } } : {};
    await channel.handleWebhook({ update_id: 2, message: { message_id: 2, date: Math.floor(Date.now() / 1000), chat, from: { id: c.sender, is_bot: false, first_name: 'Fixture', username: 'owner' }, text: c.text, ...replyTo } });
    await new Promise<void>(resolve => setImmediate(resolve));
    results.push({ cas: c.name, botConnu: channel.getStatus().info?.botUsername ?? null, entreesGestionnaire: inbound.length, roles: inbound, envoisInterceptees: sent.length, appairagesEnAttente: pairing.listPending().length });
  } finally { await manager.shutdown(); }
}
console.log(JSON.stringify({
  parcours: 'TelegramChannel.connect (getMe bouchonné) → handleWebhook → ChannelManager.onMessage → resolveCompanionIdentity',
  reseau: `aucun appel réel ; fetch bouchonné (${[...new Set(fetchCalls)].join(', ')}), send intercepté`,
  results,
}, null, 2));
resetDMPairing(); resetGroupSecurity();

process.exit(0); // Standalone probe: stop only its own imported background timers.
