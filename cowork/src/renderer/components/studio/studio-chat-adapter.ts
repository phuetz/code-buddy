/**
 * Map a Cowork agent session's messages into the StudioChatPanel's lightweight
 * StudioMessage shape (bolt.new-style iterate chat). Pure + structurally typed
 * so it needs no store/session imports and is trivially testable.
 */
import type { StudioMessage } from '../studio-iterate/iterate-model.js';
import { stripPlanBlocks } from './dev-plan.js';
import { explainStudioError } from './studio-error-model.js';
import { describeUserText } from './chat-actions.js';

/**
 * Les messages d'itération partent enveloppés de consignes (édition ciblée,
 * verrous, mode discussion — voir iteration-prompt.ts) ; la bulle n'affiche
 * que la demande de l'utilisateur, préfixée en mode discussion. Une consigne
 * fabriquée par App Studio (Verify, corrections, suite du plan…) n'a pas de
 * demande : la bulle écrit son libellé au rendu (voir chat-actions.ts) et
 * cette fonction renvoie une chaîne vide.
 */
export function visibleUserText(text: string): string {
  const view = describeUserText(text);
  if (view.kind === 'plain') return text;
  if (view.kind === 'request') return view.mode === 'discuss' ? `💬 ${view.request}` : view.request;
  return view.request ?? '';
}

export interface ChatSourceMessage {
  id: string;
  role: string; // 'user' | 'assistant' | 'system'
  content: ReadonlyArray<{ type: string; text?: string }>;
}

function rawTextOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text ?? '')
    .join('');
}

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  // ```plan blocks render as the Plan de vol card, not as raw JSON in a bubble.
  return stripPlanBlocks(rawTextOf(content));
}

/**
 * Keep only user/assistant messages that carry visible text; while the turn is
 * running, append the live partial assistant response (bolt.new-style streaming)
 * or mark the last assistant bubble as streaming.
 */
export function sessionToStudioMessages(
  messages: ReadonlyArray<ChatSourceMessage>,
  opts: { running?: boolean; partial?: string } = {},
): StudioMessage[] {
  const out: StudioMessage[] = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.role === 'user') {
      // Le texte envoyé tel quel (bloc ```plan compris) : la reconnaissance et les détails en ont besoin.
      const view = describeUserText(rawTextOf(m.content));
      if (view.kind === 'action') {
        out.push({ id: m.id, role: 'user', text: view.request ?? '', action: view.action, details: view.details });
        continue;
      }
      const text = view.kind === 'request' ? (view.mode === 'discuss' ? `💬 ${view.request}` : view.request) : stripPlanBlocks(view.text);
      if (text) out.push({ id: m.id, role: 'user', text });
      continue;
    }
    const text = textOf(m.content);
    if (!text) continue;
    const problem = explainStudioError(text);
    out.push({ id: m.id, role: m.role, text, ...(problem ? { problem } : {}) });
  }
  if (opts.running) {
    const partial = stripPlanBlocks(opts.partial ?? '');
    if (partial) {
      // The turn is streaming a fresh assistant reply not yet in `messages`.
      out.push({ id: 'partial-stream', role: 'assistant', text: partial, streaming: true });
    } else {
      const last = out[out.length - 1];
      if (last && last.role === 'assistant') last.streaming = true;
      else out.push({ id: 'partial-stream', role: 'assistant', text: '', streaming: true });
    }
  }
  return out;
}
