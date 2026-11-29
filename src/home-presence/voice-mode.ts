/**
 * Voice mode — may the assistant speak aloud on the default output
 * (the Bose speakers)? Pure decision with an injected clock, plus the
 * settings the user sets and the "silence" latch.
 *
 * Settings file (`~/.codebuddy/presence.json`, optional; French keys):
 *   { "voixSurBose": true, "heuresCalmes": { "debut": "22:00", "fin": "08:00" } }
 * Absent or unreadable ⇒ switch OFF (the safe value).
 * CODEBUDDY_PRESENCE_USER_NAME selects the name used in explanations.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PresenceState } from './presence-service.js';

export interface QuietHours {
  start: string;
  end: string;
}

export interface VoiceSettings {
  /** General switch, OFF by default, set by the user. */
  boseEnabled: boolean;
  quietHours: QuietHours;
}

export const DEFAULT_VOICE_SETTINGS: Readonly<VoiceSettings> = Object.freeze({
  boseEnabled: false,
  quietHours: Object.freeze({ start: '22:00', end: '08:00' }),
});

export type VoiceReason =
  | 'ok'
  | 'switch_off'
  | 'presence_away'
  | 'presence_unknown'
  | 'alexa_series'
  | 'quiet_hours'
  | 'silence_requested';

export interface VoiceDecisionInput {
  presence: PresenceState;
  settings: VoiceSettings;
  now: number;
  silenced: boolean;
  alexaSeriesActive: boolean;
}

export interface VoiceDecision {
  mode: 'maison' | 'dehors' | 'inconnu';
  playOnBose: boolean;
  reason: VoiceReason;
  replyStyle: 'normal' | 'court';
  /** Where a spoken reply should go: speakers, the phone, or nowhere. */
  voiceTarget: 'bose' | 'telephone' | 'aucune';
  explanation: string;
}

export function defaultSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEBUDDY_PRESENCE_SETTINGS?.trim() || join(homedir(), '.codebuddy', 'presence.json');
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function minutesOf(hhmm: string): number | null {
  const m = HHMM.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function loadVoiceSettings(path: string = defaultSettingsPath()): VoiceSettings {
  let parsed: { voixSurBose?: unknown; heuresCalmes?: { debut?: unknown; fin?: unknown } };
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as typeof parsed;
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS, quietHours: { ...DEFAULT_VOICE_SETTINGS.quietHours } };
  }
  const start = parsed.heuresCalmes?.debut;
  const end = parsed.heuresCalmes?.fin;
  const quietHours =
    typeof start === 'string' &&
    typeof end === 'string' &&
    minutesOf(start) !== null &&
    minutesOf(end) !== null
      ? { start, end }
      : { ...DEFAULT_VOICE_SETTINGS.quietHours };
  return { boseEnabled: parsed.voixSurBose === true, quietHours };
}

/** Local wall-clock check; a range may cross midnight (22:00 → 08:00). */
export function isInQuietHours(now: number, quiet: QuietHours): boolean {
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === null || end === null) return true; // unreadable range: stay quiet
  if (start === end) return false;
  const d = new Date(now);
  const m = d.getHours() * 60 + d.getMinutes();
  return start < end ? m >= start && m < end : m >= start || m < end;
}

const SILENCE_WORDS = new Set([
  'silence',
  'chut',
  'tais toi',
  'tais-toi',
  'stop la voix',
  'coupe la voix',
]);

/** The whole utterance is a silence word (not a sentence that happens to contain one). */
export function isSilenceCommand(text: string): boolean {
  const t = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > 0 && SILENCE_WORDS.has(t);
}

/** "Silence" holds for a bounded time (default 1 h) or until resumed. */
export class SilenceLatch {
  private until: number | null = null;

  silence(now: number, durationMs = 60 * 60_000): number {
    this.until = now + durationMs;
    return this.until;
  }

  resume(): void {
    this.until = null;
  }

  isSilenced(now: number): boolean {
    return this.until !== null && now < this.until;
  }
}

export function decideVoiceOutput(input: VoiceDecisionInput): VoiceDecision {
  const userName = process.env.CODEBUDDY_PRESENCE_USER_NAME?.trim() || "l'utilisateur";
  if (input.presence === 'away') {
    return {
      mode: 'dehors',
      playOnBose: false,
      reason: 'presence_away',
      replyStyle: 'court',
      voiceTarget: 'telephone',
      explanation:
        `${userName} est dehors : réponse courte, voix dans le téléphone, rien sur les Bose.`,
    };
  }
  if (input.presence === 'inconnu') {
    return {
      mode: 'inconnu',
      playOnBose: false,
      reason: 'presence_unknown',
      replyStyle: 'court',
      voiceTarget: 'telephone',
      explanation: 'Présence inconnue : traitée comme « pas à la maison », aucun son sur les Bose.',
    };
  }
  const home = (
    reason: VoiceReason,
    voiceTarget: VoiceDecision['voiceTarget'],
    explanation: string
  ): VoiceDecision => ({
    mode: 'maison',
    playOnBose: reason === 'ok',
    reason,
    replyStyle: 'normal',
    voiceTarget,
    explanation,
  });
  if (!input.settings.boseEnabled) {
    return home(
      'switch_off',
      'telephone',
      `À la maison, mais la voix sur les Bose est désactivée (réglage de ${userName}).`
    );
  }
  if (input.alexaSeriesActive) {
    return home(
      'alexa_series',
      'aucune',
      'Une série Alexa peut tourner : aucun son, pour ne pas parler par-dessus.'
    );
  }
  if (isInQuietHours(input.now, input.settings.quietHours)) {
    return home(
      'quiet_hours',
      'telephone',
      `Heures calmes (${input.settings.quietHours.start}–${input.settings.quietHours.end}) : rien sur les Bose.`
    );
  }
  if (input.silenced) {
    return home(
      'silence_requested',
      'telephone',
      `${userName} a demandé le silence : rien sur les Bose.`
    );
  }
  return home(
    'ok',
    'bose',
    'À la maison, interrupteur ouvert, hors heures calmes : réponse dite sur les Bose.'
  );
}
