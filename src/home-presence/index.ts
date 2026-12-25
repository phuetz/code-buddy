/**
 * Home presence and voice mode (opt-in `CODEBUDDY_PRESENCE=true`).
 *
 * Nothing in Code Buddy imports this module yet: without the variable the
 * product is byte-identical. See docs/reports/2026-10/RAPPORT-PRESENCE-MAISON.md
 * for the wiring left to do after the position and cb-vocal lots.
 */
export {
  distanceM,
  loadHomeZone,
  defaultPlacesPath,
  type HomeZone,
  type HomeZoneLoad,
} from './home-zone.js';
export {
  PresenceService,
  type PresencePositionInput,
  type PresenceServiceOptions,
  type PresenceSnapshot,
  type PresenceSource,
  type PresenceState,
} from './presence-service.js';
export {
  DEFAULT_VOICE_SETTINGS,
  SilenceLatch,
  decideVoiceOutput,
  defaultSettingsPath,
  isInQuietHours,
  isSilenceCommand,
  loadVoiceSettings,
  type QuietHours,
  type VoiceDecision,
  type VoiceDecisionInput,
  type VoiceReason,
  type VoiceSettings,
} from './voice-mode.js';
export {
  createAlexaSeriesProbe,
  defaultAlexaLockPath,
  type AlexaSeriesProbe,
  type AlexaSeriesStatus,
} from './alexa-guard.js';
export {
  PresenceHub,
  isPresenceEnabled,
  shortenForAway,
  type PresenceHubOptions,
  type SpeechSynthesizer,
  type SpokenReply,
} from './presence-hub.js';
export { handlePresenceMessage, type PresenceReply } from './presence-messages.js';
