import { renderOutput } from '../conversation/output-presentation.js';
import type { AlexaMessage } from './alexa-inbox.js';
import type { ReplyFn } from './voice-loop.js';
import type { ConversationTurn } from '../conversation/types.js';

export type AlexaReplyChannel = 'auto' | 'voice' | 'telegram' | 'both';

export interface AlexaConversationDeps {
  think: ReplyFn;
  voiceActive: () => Promise<boolean>;
  speak: (text: string) => Promise<boolean>;
  telegram: (text: string) => Promise<boolean>;
  remember: (turn: ConversationTurn, id: string) => Promise<unknown>;
  publish?: (request: string, answer: string) => Promise<void>;
}

export function alexaReplyChannel(env: NodeJS.ProcessEnv): AlexaReplyChannel {
  const mode = env.CODEBUDDY_ALEXA_INBOX_REPLY_CHANNEL || 'auto';
  if (!['auto', 'voice', 'telegram', 'both'].includes(mode)) {
    throw new Error('Invalid Alexa reply channel');
  }
  return mode as AlexaReplyChannel;
}

/** One generation and one canonical conversation turn, regardless of the output count.
 * Record without voice mirroring: channel choice must never cause an extra Telegram send.
 */
export function makeAlexaConversation(deps: AlexaConversationDeps, mode: AlexaReplyChannel) {
  return async (message: AlexaMessage): Promise<void> => {
    const input = `[Message dicté à Alexa — source alexa:lisa-maison]\n${message.texte}`;
    await deps.remember({ role: 'user', content: input }, `alexa:${message.requete}:user`);
    const answer = (await deps.think(input))?.trim();
    if (!answer) throw new Error('Empty Alexa response');
    const spoken = renderOutput(answer, 'spoken');
    await deps.publish?.(message.requete, spoken);
    await deps.remember({ role: 'assistant', content: answer }, `alexa:${message.requete}:assistant`);
    const channel = mode === 'auto' ? await deps.voiceActive() ? 'voice' : 'telegram' : mode;
    let delivered = true;
    if (channel === 'voice' || channel === 'both') {
      try { delivered = await deps.speak(spoken); } catch { delivered = false; }
    }
    if (channel === 'telegram' || channel === 'both') {
      try { delivered = await deps.telegram(answer) && delivered; } catch { delivered = false; }
    }
    if (!delivered) throw new Error('Alexa response delivery failed');
  };
}

/** Use the established voice brain and its ACT posture, shared dialogue and existing channels.
 * No acknowledgement hook: Telegram-only turns must not announce themselves in the room.
 */
export async function createAlexaConversation(isVoiceWired: () => boolean): Promise<{
  respond: (message: AlexaMessage) => Promise<void>;
  dispose: () => void;
}> {
  const mode = alexaReplyChannel(process.env);
  const [{ makeHybridReply, classifyLisaIntrospection }, { describeVoiceReadiness, sayNow },
    { getCrossChannelConversationBridge }] = await Promise.all([
    import('./hybrid-reply.js'),
    import('./voice-loop.js'),
    import('../conversation/cross-channel-bridge.js'),
  ]);
  const readiness = describeVoiceReadiness();
  const publish = process.env.CODEBUDDY_ALEXA_RESPONSES === 'true'
    ? (await import('./alexa-responses.js')).createAlexaResponseWriter(process.env)
    : undefined;
  const bridge = getCrossChannelConversationBridge();
  const think = makeHybridReply({
    permissionMode: readiness.act ? readiness.permissionMode ?? 'default' : 'plan',
    cwd: process.env.CODEBUDDY_SENSORY_SPEAK_CWD,
    ...(!readiness.act ? { classify: (heard: string) => classifyLisaIntrospection(heard) !== null } : {}),
    sharedHistory: () => bridge.isActive() ? bridge.history() : [],
  });
  return {
    dispose: () => think.dispose(),
    respond: makeAlexaConversation({
      think,
      ...(publish ? { publish } : {}),
      voiceActive: async () => {
        if (!isVoiceWired()) return false;
        try {
          const { readPresenceContext } = await import('../memory/presence-injector.js');
          return (await readPresenceContext()).hasMatch === true;
        } catch { return false; }
      },
      speak: (text) => sayNow(text, { phoneDelivery: 'never' }),
      telegram: async (text) => {
        // The bridge target is the already configured private conversation with the owner.
        bridge.isActive(); // Refresh the cross-process rendezvous before reading its target.
        const target = bridge.config.target;
        if (target?.channel === 'telegram') {
          const { getChannelManager } = await import('../channels/core.js');
          const result = await getChannelManager().send('telegram', {
            channelId: target.channelId,
            content: text,
            contentType: 'text',
            parseMode: 'plain',
            ...(target.threadId ? { threadId: target.threadId } : {}),
          });
          if (result.success) return true;
          if (target.channelId !== process.env.CODEBUDDY_SENSORY_ALERT_CHAT) return false;
        }
        const { sendTelegramAlert } = await import('./alert.js');
        return sendTelegramAlert(text);
      },
      remember: (turn, id) => bridge.recordTargetChannelTurnDurably(turn, id),
    }, mode),
  };
}
