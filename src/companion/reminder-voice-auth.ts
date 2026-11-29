/** Fresh owner confirmation for reminder commands heard by the room microphone. */
import { randomBytes } from 'node:crypto';
import type { CompanionIdentity } from './companion-identity.js';
import * as rem from './reminders.js';

const CONFIRM_TTL_MS = 120_000;
const CONFIRM_RE = /^confirme rappel ([a-f0-9]{12})$/i;
/** Deliberately narrow: ambiguous recollections and management questions belong to the model. */
function ownerCreationRequest(text: string): boolean {
  const direct = text.trim().replace(/^(?:(?:hey|salut|bonjour|lisa|alexa)[\s,!:]+)+/iu, '');
  if (/^(?:(?:peux[- ]tu|pourrais[- ]tu|tu peux)\s+(?:me\s+)?)?(?:mets?|crée[r]?|programme[r]?|ajoute[r]?)\s+(?:moi\s+)?un rappel\b/iu.test(direct)
    || /^(?:je\s+)?(?:veux|voudrais)\s+un rappel\b/iu.test(direct)) return true;
  const request = [...text.matchAll(/\b(?:rappelle[- ]?moi|pense à me rappeler)\s+/giu)].at(-1);
  if (!request) return false;
  const body = text.slice(request.index! + request[0].length);
  if (/^(?:(?:à|a|de|dans)\s+)?(?:qui|quoi|quel(?:le)?s?|comment|pourquoi|quand|où)\b/iu.test(body)) return false;
  // Action or time/cadence first. Ambiguous nominal requests use the normal model path.
  // Other nominal phrases, e.g. "le nom du film", are left to the model even with an hour.
  return /^(?:(?:de\s+|d['’])(?:[\p{L}]+(?:er|ir|re))\b|(?:à|a)\s|(?:dans|demain|apr[èe]s[- ]demain|aujourd['’]hui|ce soir|ce matin)\b|(?:tous les|chaque|les)\s+(?:jours?|soirs?|lundis?|mardis?|mercredis?|jeudis?|vendredis?|samedis?|dimanches?)\b)/iu.test(body);
}

function hasOwnerTimeCue(text: string): boolean {
  // Do not ask for an hour already supplied but outside the deterministic parser's grammar.
  return /\d|\b(?:midi|minuit|heures?|minutes?|secondes?)\b|(?:\bdans|(?:^|\s)[àa])\s+(?:un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix|onze|douze|treize|quatorze|quinze|seize|vingt|trente|quarante|cinquante|soixante)\b/iu.test(text);
}

type Action =
  | { kind: 'create'; input: rem.AddReminderInput }
  | { kind: 'ack' | 'snooze' | 'undo' | 'remove' | 'disable'; id: string; label: string; text?: string; firedAt?: number };

interface Pending { action: Action; expiresAt: number }

export interface ReminderVoiceDeps {
  identity: CompanionIdentity;
  robotName: string;
  speak: (text: string) => Promise<void>;
  notifyOwner: (text: string) => Promise<boolean>;
}

function addressedBody(text: string, robotName: string, now: number): string | null {
  const name = robotName.trim();
  if (!name) return null;
  const escaped = name.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
  const prefix = new RegExp('^(?:(?:hey|salut|bonjour)\\s+)?' + escaped + '(?:[\\s,!:]+)(.+)$', 'iu');
  const spoken = text.trim();
  const body = spoken.match(prefix)?.[1]?.trim();
  // A third-person mention at the start of a sentence is not a vocative address.
  const command = /^(?:rappelle|pense|note|c['’ ]est|j['’ ]ai|j['’‘ʼ]les|je |dans |plus tard|repousse|annule|annuler|efface|oublie|supprime|retire|desactive|désactive|coupe|suspends|arrete|arrête|non |erreur|pas ça|pas ca|done|taken|snooze|quels|qu['’ ]est|mon agenda|mon planning|mes rappels)\b/iu;
  // An acknowledgement can extend the address grammar only when it binds to a pending reminder.
  if (body && (command.test(body) || rem.matchAck(body, now) !== null)) return body;
  // "Oui Lisa, je les ai pris" and "Je les ai pris, merci Lisa" address the robot too, but only
  // for an acknowledgement that binds once the name is dropped. "ah bon" stays out of the leads.
  const lead = new RegExp(
    '^((?:(?:oui|ouais|ok|okay|voil[aà]|merci|c[\'’ ]est bon|ah oui|ah ouais)[\\s,!:]+)+)'
      + escaped + '[\\s,!:]+(.+)$',
    'iu',
  ).exec(spoken);
  const ack = lead ? lead[1]! + lead[2]! : trailingVocative(spoken, name);
  return ack && rem.matchAck(ack, now) !== null ? ack.trim() : null;
}

/** "<body>, Lisa." -> "<body>", scanned without backtracking. */
function trailingVocative(spoken: string, name: string): string | undefined {
  let end = spoken.length;
  while (end > 0 && /[\s.,!…]/u.test(spoken[end - 1]!)) end -= 1;
  const start = end - name.length;
  if (start <= 0 || spoken.slice(start, end).toLowerCase() !== name.toLowerCase()) return undefined;
  if (!/[\s,!:]/u.test(spoken[start - 1]!)) return undefined;
  return spoken.slice(0, start).trim() || undefined;
}

function isAuthenticatedOwner(identity: CompanionIdentity): boolean {
  if (identity.role !== 'owner' || identity.confidence !== 'high') return false;
  if (identity.channel === 'pwa') return true;
  if (identity.channel !== 'telegram' || !identity.userId) return false;
  // The ordinary Telegram resolver also trusts an allowlisted chat. In a group chat that
  // identifies the destination, not the sender; a member must not confirm for the owner.
  return identity.userId === identity.chatId
    || identity.reason === 'telegram_sender_id_allowed'
    || identity.reason === 'telegram_username_allowed';
}

async function classify(text: string, now: number): Promise<Action | 'private-read' | null> {
  const undo = rem.peekUndo(text, now);
  if (undo) return { kind: 'undo', ...undo, text };
  if (rem.isSnoozeCommand(text, now)) {
    const target = rem.pendingAcks(now)[0];
    if (target) return { kind: 'snooze', id: target.id, label: target.label, text, firedAt: target.firedAt };
  }
  const ackId = rem.matchAck(text, now);
  if (ackId) {
    const target = rem.pendingAcks(now).find((item) => item.id === ackId);
    if (target) return { kind: 'ack', id: target.id, label: target.label, text, firedAt: target.firedAt };
  }
  const command = rem.parseReminderCommand(text);
  if (command?.kind === 'list' || command?.kind === 'agenda') return 'private-read';
  if (command?.kind === 'remove' || command?.kind === 'disable') {
    const items = await rem.listReminders();
    const target = rem.matchReminderByLabel(
      items.filter((item) => item.enabled || command.kind === 'remove'),
      command.target,
    );
    return target ? { kind: command.kind, id: target.id, label: target.label } : 'private-read';
  }
  const input = rem.parseVoiceReminder(text, new Date(now));
  return input ? { kind: 'create', input } : null;
}

function summary(action: Action): string {
  if (action.kind === 'create') {
    return 'Créer le rappel « ' + action.input.label + ' » à ' + action.input.time
      + ' ' + rem.reminderCadencePhrase(action.input);
  }
  const verbs = { ack: 'Acquitter', snooze: 'Reporter', undo: 'Annuler',
    remove: 'Supprimer', disable: 'Désactiver' };
  return verbs[action.kind] + ' le rappel « ' + action.label + ' »';
}

async function execute(action: Action, now: number): Promise<string | null> {
  if (action.kind === 'create') {
    const created = await rem.addReminder(action.input);
    rem.noteCreatedForUndo(created, now);
    return 'C’est noté : ' + created.label + ', ' + rem.reminderCadencePhrase(created)
      + ' à ' + created.time + '.';
  }
  if (action.kind === 'ack') {
    if (!rem.pendingAcks(now).some((item) => item.id === action.id && item.firedAt === action.firedAt)) return null;
    const done = await rem.markDone(action.id, 'telegram', new Date(now));
    return done ? rem.reminderReadback(done.label) : null;
  }
  if (action.kind === 'snooze') {
    const current = rem.pendingAcks(now)[0];
    if (current?.id !== action.id || current.firedAt !== action.firedAt) return null;
    const snoozed = await rem.snoozePending(action.text ?? '', now);
    return snoozed?.id === action.id
      ? 'D’accord, je te le rappelle dans ' + Math.round(snoozed.delayMs / 60_000) + ' minutes.'
      : null;
  }
  if (action.kind === 'undo') {
    if (rem.peekUndo(action.text ?? '', now)?.id !== action.id) return null;
    const undone = rem.undoPending(action.text ?? '', now);
    return undone?.id === action.id && await rem.removeReminder(action.id)
      ? 'OK, j’annule le rappel : ' + action.label + '.' : null;
  }
  const current = (await rem.listReminders()).find((item) => item.id === action.id);
  if (!current || current.label !== action.label) return null;
  if (action.kind === 'remove') {
    return await rem.removeReminder(action.id)
      ? 'J’ai supprimé le rappel : ' + action.label + '.' : null;
  }
  return await rem.setReminderEnabled(action.id, false)
    ? 'J’ai désactivé le rappel : ' + action.label + '.' : null;
}

export function createReminderVoiceCoordinator(options: {
  now?: () => number;
  code?: () => string;
} = {}) {
  const now = options.now ?? Date.now;
  const code = options.code ?? (() => randomBytes(6).toString('hex'));
  const pending = new Map<string, Pending>();

  return {
    async handleVoice(text: string, deps: ReminderVoiceDeps): Promise<boolean> {
      const heardAt = now();
      const body = addressedBody(text, deps.robotName, heardAt);
      const action = await classify(body ?? text, heardAt);
      if (!action) return false;
      // An engagement window or a greeting is not an address for an action.
      if (!body) return true;
      if (action === 'private-read') {
        await deps.speak('Consulte tes rappels depuis ton canal privé authentifié.');
        return true;
      }
      // The microphone supplies at most "present", never owner identity.
      pending.clear();
      const token = code();
      if (!/^[a-f0-9]{12}$/i.test(token)) throw new Error('invalid reminder confirmation code');
      pending.set(token.toLowerCase(), { action, expiresAt: now() + CONFIRM_TTL_MS });
      const prompt = summary(action) + ' ? Réponds « confirme rappel ' + token
        + ' » depuis Telegram ou la PWA.';
      const sent = await deps.notifyOwner(prompt);
      await deps.speak(sent
        ? 'Je t’ai demandé confirmation sur ton canal privé avant de toucher au rappel.'
        : prompt);
      return true;
    },
    async handleOwnerRequest(text: string, identity: CompanionIdentity): Promise<{
      handled: boolean; success: boolean; text?: string;
    }> {
      if (!isAuthenticatedOwner(identity) || !ownerCreationRequest(text)) {
        return { handled: false, success: false };
      }
      const input = rem.parseVoiceReminder(text, new Date(now()));
      if (input?.label === 'rappel') {
        return { handled: true, success: false, text: 'Qu’est-ce que tu veux que je te rappelle ?' };
      }
      if (!input) {
        if (hasOwnerTimeCue(text)) return { handled: false, success: false };
        return { handled: true, success: false, text: 'À quelle heure veux-tu que je te le rappelle ? Reformule avec l’heure et ce que tu veux que je te rappelle.' };
      }
      try {
        const result = await execute({ kind: 'create', input }, now());
        return { handled: true, success: Boolean(result), text: result ?? 'Je n’ai pas pu enregistrer ce rappel.' };
      } catch {
        return { handled: true, success: false, text: 'Je n’ai pas pu enregistrer ce rappel. Peux-tu réessayer ?' };
      }
    },
    async confirm(text: string, identity: CompanionIdentity): Promise<{
      handled: boolean; success: boolean; text?: string;
    }> {
      const match = text.trim().match(CONFIRM_RE);
      if (!match) return { handled: false, success: false };
      if (!isAuthenticatedOwner(identity)) {
        return { handled: true, success: false, text: 'Confirmation refusée : identité propriétaire requise.' };
      }
      const key = match[1]!.toLowerCase();
      const request = pending.get(key);
      if (!request || now() >= request.expiresAt) {
        pending.delete(key);
        return { handled: true, success: false, text: 'Cette confirmation a expiré ou a déjà été utilisée.' };
      }
      pending.delete(key); // one-shot, before asynchronous store writes
      try {
        const result = await execute(request.action, now());
        return result
          ? { handled: true, success: true, text: result }
          : { handled: true, success: false, text: 'Le rappel a changé ou sa fenêtre a expiré. Redemande à Lisa.' };
      } catch {
        return { handled: true, success: false, text: 'Je n’ai pas pu modifier ce rappel.' };
      }
    },
  };
}

/** Shared by local speech and authenticated companion channels within one process. */
export const reminderVoiceCoordinator = createReminderVoiceCoordinator();
