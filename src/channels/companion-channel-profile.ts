/**
 * Light « companion » channel profile: spokenPrompt + relational context +
 * the last 10 turns, without the agent system prompt or the tool catalogue.
 *
 * Opt-in: CODEBUDDY_CHANNEL_PROFILE=companion
 * Automatic: CODEBUDDY_COMPANION_PERSONA is set and the message is not a command.
 * Commands (`/…`, « lance », « code ») keep the full agent profile.
 */

import { estimateTokens } from '../utils/token-counter.js';
import type { ConversationTurn } from '../conversation/types.js';
import type { CodeBuddyMessage } from '../codebuddy/client.js';
import { resolveCompanionPersona } from '../companion/personas/index.js';
import { limitsContractGuidance } from '../companion/reply-augment.js';
import {
  companionHistorySessionKey,
  readCompanionChannelHistory,
} from '../companion/channel-history.js';
import { formatOpenClawWorkspaceContext } from '../openclaw/workspace-files.js';

export const COMPANION_CHANNEL_HISTORY_LIMIT = 10;
export const COMPANION_CHANNEL_TURN_CHAR_CAP = 400;
export const DEFAULT_CHANNEL_WAIT_NOTICE_MS = 20_000;
export const DEFAULT_COMPANION_ROBOT_NAME = 'Lisa';
export const NEUTRAL_COMPANION_ADDRESSEE = 'la personne que tu aimes';

export const DEFAULT_COMPANION_SPOKEN_PROMPT =
  'Tu es Lisa, une voix amie. Français, tutoiement, phrases courtes. ' +
  'Pas de markdown, pas d’emojis lus, pas de XML, pas de scores.';

const AGENT_INTENT_RE = /(?:^|\s)\/\S+|\blance\b|\bcode\b/i;

export interface CompanionChannelProfileInput {
  text: string;
  isCommand?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function isChannelAgentIntent(text: string, isCommand = false): boolean {
  if (isCommand) return true;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/')) return true;
  return AGENT_INTENT_RE.test(trimmed);
}

export function isCompanionSurfaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const profile = (env.CODEBUDDY_CHANNEL_PROFILE ?? '').trim().toLowerCase();
  if (profile === 'agent' || profile === 'full') return false;
  if (profile === 'companion') return true;
  return (env.CODEBUDDY_COMPANION_PERSONA ?? '').trim().length > 0;
}

export function shouldUseCompanionChannelProfile(
  input: CompanionChannelProfileInput,
): boolean {
  if (isChannelAgentIntent(input.text, input.isCommand === true)) return false;
  return isCompanionSurfaceEnabled(input.env ?? process.env);
}

export function channelWaitNoticeMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.CODEBUDDY_CHANNEL_WAIT_NOTICE_MS);
  if (!Number.isFinite(configured) || configured < 0) return DEFAULT_CHANNEL_WAIT_NOTICE_MS;
  return Math.min(120_000, Math.floor(configured));
}

export function companionWaitNoticeText(): string {
  return 'Je réfléchis, quelques secondes…';
}

export function buildCompanionIdentityBlock(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const robot = (env.CODEBUDDY_ROBOT_NAME ?? '').trim() || DEFAULT_COMPANION_ROBOT_NAME;
  const userName = (env.CODEBUDDY_USER_NAME ?? '').trim();
  const addressee = userName || NEUTRAL_COMPANION_ADDRESSEE;
  const lines = [
    `Identité : TU es ${robot}. « ${robot} » est TON prénom, jamais celui de ton interlocuteur.`,
    `Tu parles à ${addressee}. Ne l'appelle JAMAIS ${robot}.`,
  ];
  if (!userName) {
    lines.push('Tu ne connais pas son prénom : ne l’invente pas, ne le devine pas.');
  }
  lines.push(
    `Dans l’historique, le rôle « user » est ${userName || 'lui ou elle'} et le rôle « assistant » est toi.`,
  );
  lines.push(
    'Parle avec chaleur et simplicité, sans formule d’accueil professionnelle ni offre d’aide non sollicitée. Quand une aide est demandée, utilise tes capacités et les autorisations disponibles.',
  );
  return lines.join(' ');
}

function capTurn(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= COMPANION_CHANNEL_TURN_CHAR_CAP) return trimmed;
  return `${trimmed.slice(0, COMPANION_CHANNEL_TURN_CHAR_CAP).trimEnd()}…`;
}

export interface CompanionChannelPrompt {
  system: string;
  messages: CodeBuddyMessage[];
  tokenEstimate: number;
}

export function buildCompanionChannelPrompt(options: {
  spokenPrompt: string;
  relationalContext?: string;
  history?: ConversationTurn[];
  userText: string;
  env?: NodeJS.ProcessEnv;
  extraSystem?: string;
}): CompanionChannelPrompt {
  const spoken = options.spokenPrompt.trim() || DEFAULT_COMPANION_SPOKEN_PROMPT;
  const relational = options.relationalContext?.trim() ?? '';
  const identity = buildCompanionIdentityBlock(options.env ?? process.env);
  const limits = limitsContractGuidance(options.env ?? process.env);
  const extra = options.extraSystem?.trim() ?? '';
  const reminderGuidance = options.env?.CODEBUDDY_REMINDERS === 'false' ? ''
    : 'Tu sais programmer des rappels. Ne refuse jamais un rappel par personnalité, même pour des médicaments. Si la demande est incomplète, demande l’heure ou une reformulation. Ne dis qu’un rappel est enregistré qu’après confirmation du stockage.';
  const system = [identity, spoken, limits, reminderGuidance, relational, extra].filter(Boolean).join('\n\n');
  const history = (options.history ?? [])
    .filter((turn) => turn.content.trim())
    .slice(-COMPANION_CHANNEL_HISTORY_LIMIT)
    .map((turn) => ({
      role: turn.role === 'assistant' ? ('assistant' as const) : ('user' as const),
      content: capTurn(turn.content),
    }));
  const messages: CodeBuddyMessage[] = [
    { role: 'system', content: system },
    ...history,
    { role: 'user', content: options.userText.trim() },
  ];
  const tokenEstimate = estimateTokens(
    messages.map((message) => String(message.content ?? '')).join('\n'),
  );
  return { system, messages, tokenEstimate };
}

export async function assembleCompanionChannelPrompt(options: {
  userText: string;
  history?: ConversationTurn[];
  env?: NodeJS.ProcessEnv;
  relationalContext?: string;
  extraSystem?: string;
  sessionKey?: string;
  /** See RunCompanionTurnOptions. */
  withoutOwnerData?: boolean;
}): Promise<CompanionChannelPrompt> {
  const guest = options.withoutOwnerData === true;
  const env = guest ? { ...(options.env ?? process.env), CODEBUDDY_USER_NAME: undefined } : options.env ?? process.env;
  const persona = resolveCompanionPersona(env);
  const spokenPrompt = persona?.spokenPrompt ?? DEFAULT_COMPANION_SPOKEN_PROMPT;
  let relational = options.relationalContext?.trim() ?? '';
  if (!relational && !guest && env.CODEBUDDY_COMPANION_RELATIONAL === 'true') {
    try {
      const { buildRelationalContext } = await import('../companion/relational-context.js');
      relational = await Promise.race([
        buildRelationalContext({
          includePresence: false,
          includeInnerLife: false,
          includeSelfEvolution: false,
        }),
        new Promise<string>((resolve) => {
          setTimeout(() => resolve(''), 80).unref?.();
        }),
      ]);
    } catch {
      relational = '';
    }
  }
  const liveHistory = options.history?.filter((turn) => turn.content.trim()) ?? [];
  const history = liveHistory.length || guest
    ? liveHistory
    : readCompanionChannelHistory(companionHistorySessionKey({ sessionKey: options.sessionKey, env }), env);
  const openclaw = guest ? '' : formatOpenClawWorkspaceContext(env);
  const extraSystem = [options.extraSystem, openclaw].filter(Boolean).join('\n\n');
  return buildCompanionChannelPrompt({
    spokenPrompt,
    relationalContext: relational,
    history,
    userText: options.userText,
    env,
    ...(extraSystem ? { extraSystem } : {}),
  });
}
