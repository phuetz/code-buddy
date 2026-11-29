#!/usr/bin/env bash
# Recette MANUELLE par le pilote. Ne jamais lancer dans une session sans accord d'envoi.
set -euo pipefail
: "${TELEGRAM_BOT_TOKEN:?Définir le jeton dans l’environnement, sans l’imprimer}"
: "${TELEGRAM_CHAT_ID:?Définir l’identifiant numérique de votre conversation privée}"
export CODEBUDDY_TELEGRAM_WIDGETS=true
cd "$(dirname "$0")/.."
node --import tsx --input-type=module <<'JS'
import { TelegramChannel } from './src/channels/telegram/client.ts';
import { TelegramRunWidget } from './src/channels/telegram/widget-run.ts';
import { loadTelegramWidgetsConfig } from './src/config/telegram-widgets.ts';
import { deflateSync } from 'node:zlib';
const chat = process.env.TELEGRAM_CHAT_ID;
if (!/^[1-9]\d*$/.test(chat)) throw new Error('Conversation privée numérique requise');
const bot = new TelegramChannel({ type: 'telegram', enabled: true, token: process.env.TELEGRAM_BOT_TOKEN, adminUsers: [chat] });
const config = loadTelegramWidgetsConfig();
for (const key of ['runHtml', 'approvalHtml']) console.log(key, { bytes: Buffer.byteLength(config[key]), zlib9: deflateSync(config[key], { level: 9 }).length });
const run = new TelegramRunWidget(bot, chat);
await run.start();
run.observe({ type: 'tool_calls', toolCalls: [{ id: 'demo', type: 'function', function: { name: 'view_file', arguments: '{}' } }] });
await new Promise(resolve => setTimeout(resolve, config.updateIntervalMs));
await run.finish('completed', 0);
let decided = false;
const delivered = await bot.sendWidgetApproval(chat, chat, Date.now() + 120000, async approved => {
  decided = true; console.log(approved ? 'APPROUVÉ (simulation, aucun outil exécuté)' : 'REFUSÉ'); return true;
}, undefined, { toolName: 'bash', summary: 'printf démonstration — simulation sans exécution' });
if (!delivered) throw new Error('Widget indisponible : consulter la configuration et le journal');
console.log('Consultez Voir l’opération, puis appuyez sur Approuver/Refuser, puis vérifiez les boutons sur un ancien client. Attente 120 s.');
let offset = 0;
const deadline = Date.now() + 120000;
while (!decided && Date.now() < deadline) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getUpdates`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ offset, timeout: 5, allowed_updates: ['widget_query', 'callback_query'] }),
    signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(`getUpdates refusé (${payload.error_code})`);
  for (const update of payload.result) {
    offset = update.update_id + 1;
    if (update.widget_query || update.callback_query) await bot.handleWebhook(update);
  }
}
if (!decided) { console.log('Aucune décision reçue ; recette incomplète.'); process.exitCode = 1; }
JS
