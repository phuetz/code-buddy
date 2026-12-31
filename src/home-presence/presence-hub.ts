/**
 * PresenceHub — glue between the presence signals, the voice settings, the
 * Alexa guard and the "speak" output.
 *
 * `speak()` only PRODUCES an audio file and returns the decision "play on the
 * Bose: yes/no + reason". It never plays anything: playback belongs to the
 * conversation layer (after the cb-vocal lot), and the first real listening
 * on the speakers is the user's gesture.
 */
import { chmodSync, copyFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AlexaSeriesProbe } from './alexa-guard.js';
import type { HomeZone } from './home-zone.js';
import {
  PresenceService,
  type PresencePositionInput,
  type PresenceServiceOptions,
  type PresenceSource,
} from './presence-service.js';
import {
  DEFAULT_VOICE_SETTINGS,
  SilenceLatch,
  decideVoiceOutput,
  isSilenceCommand,
  type VoiceDecision,
  type VoiceSettings,
} from './voice-mode.js';

/** Returns the path of a freshly rendered audio file. */
export type SpeechSynthesizer = (text: string) => Promise<string>;

export interface PresenceHubOptions extends Omit<PresenceServiceOptions, 'zone'> {
  zone?: HomeZone;
  settings?: VoiceSettings;
  alexaProbe?: AlexaSeriesProbe;
  synthesize?: SpeechSynthesizer;
  outDir?: string;
}

export interface SpokenReply extends VoiceDecision {
  /** Rendered file, or null when nothing may sound at all. */
  audioPath: string | null;
  spokenText: string;
}

export function isPresenceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_PRESENCE === 'true';
}

const AWAY_MAX_SENTENCES = 2;
const AWAY_MAX_CHARS = 200;

/** Outside, replies are short: two sentences at most, 200 characters. */
export function shortenForAway(text: string): string {
  const sentences = text.trim().match(/[^.!?…]+[.!?…]+/g) ?? [];
  const kept = sentences
    .slice(0, AWAY_MAX_SENTENCES)
    .map((s) => s.trim())
    .join(' ');
  const base = kept || text.trim();
  return base.length > AWAY_MAX_CHARS ? `${base.slice(0, AWAY_MAX_CHARS).trimEnd()}…` : base;
}

async function defaultSynthesize(text: string): Promise<string> {
  // Public interface of the existing TTS (file only, no playback).
  const { synthesizeToOgg } = await import('../voice/local-tts.js');
  return synthesizeToOgg(text);
}

function moveInto(src: string, dir: string, name: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dest = join(dir, name);
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    unlinkSync(src);
  }
  if (process.platform !== 'win32') chmodSync(dest, 0o600);
  return dest;
}

export class PresenceHub {
  readonly presence: PresenceService;
  private settings: VoiceSettings;
  private readonly alexaProbe: AlexaSeriesProbe;
  private readonly synthesize: SpeechSynthesizer;
  private readonly outDir: string;
  private readonly silenceLatch = new SilenceLatch();

  constructor(options: PresenceHubOptions = {}) {
    const { settings, alexaProbe, synthesize, outDir, ...serviceOptions } = options;
    this.presence = new PresenceService(serviceOptions);
    this.settings = settings ?? {
      ...DEFAULT_VOICE_SETTINGS,
      quietHours: { ...DEFAULT_VOICE_SETTINGS.quietHours },
    };
    // No probe given ⇒ assume a series may run: the safe default.
    this.alexaProbe = alexaProbe ?? (() => ({ active: true, why: 'sonde_en_erreur' }));
    this.synthesize = synthesize ?? defaultSynthesize;
    this.outDir = outDir ?? join(homedir(), '.codebuddy', 'presence', 'voix');
  }

  setSettings(settings: VoiceSettings): void {
    this.settings = settings;
  }

  observePosition(p: PresencePositionInput, now: number): void {
    this.presence.observePosition(p, now);
  }

  clearLocation(now: number): void {
    this.presence.clearSource('location', now);
  }

  observeSignal(
    state: 'home' | 'away',
    source: PresenceSource,
    capturedAt: number,
    now: number
  ): void {
    this.presence.observeSignal(state, source, capturedAt, now);
  }

  clearSignal(source: PresenceSource, now: number): void {
    this.presence.clearSource(source, now);
  }

  silence(now: number, durationMs?: number): number {
    return this.silenceLatch.silence(now, durationMs);
  }

  resume(): void {
    this.silenceLatch.resume();
  }

  /** A user utterance: "silence" (alone) closes the speakers. Returns true if it did. */
  observeUserText(text: string, now: number): boolean {
    if (!isSilenceCommand(text)) return false;
    this.silenceLatch.silence(now);
    return true;
  }

  decide(now: number): VoiceDecision {
    return decideVoiceOutput({
      presence: this.presence.getState(now).state,
      settings: this.settings,
      now,
      silenced: this.silenceLatch.isSilenced(now),
      alexaSeriesActive: this.alexaProbe().active,
    });
  }

  async speak(text: string, now: number = Date.now()): Promise<SpokenReply> {
    const decision = this.decide(now);
    const spokenText = decision.replyStyle === 'court' ? shortenForAway(text) : text;
    if (decision.voiceTarget === 'aucune') return { ...decision, audioPath: null, spokenText };
    const rendered = await this.synthesize(spokenText);
    const ext = rendered.toLowerCase().endsWith('.wav') ? 'wav' : 'ogg';
    const audioPath = moveInto(rendered, this.outDir, `reponse-${now}.${ext}`);
    return { ...decision, audioPath, spokenText };
  }
}
