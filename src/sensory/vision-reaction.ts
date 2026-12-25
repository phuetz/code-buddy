import { requireKeyForAddress } from '../providers/address-key.js';
/**
 * Vision reaction — on a `vision/motion` event from the nervous-system daemon
 * (buddy-sense), describe the daemon's keyframe with a LOCAL vision model
 * (Ollama, `CODEBUDDY_VISION_MODEL`), record a companion percept, and — if an
 * alert chat is configured — ping the user on Telegram with the photo + caption.
 *
 * DEBOUNCED (a VLM call is 1–10s), opt-in (`CODEBUDDY_SENSORY_CAMERA=true` + a
 * shared token), best-effort, never-throws. NOTE: the old default used "gemma
 * vision" but gemma is text-only — we now use a real vision model on the keyframe
 * the daemon already captured (no re-capture → no webcam contention).
 *
 * @module sensory/vision-reaction
 */

import { fallbackData } from '../config/model-fallbacks.js';
import { getOllamaV1BaseUrl } from '../utils/ollama-url.js';
import { getGlobalEventBus } from '../events/event-bus.js';
import { logger } from '../utils/logger.js';
import type { BaseEvent } from '../events/types.js';
import { perceptionOf } from './reactions.js';
import { sendTelegramAlert } from './alert.js';
import {
  safeCameraKeyframePath,
  telegramVisionPhotoPath,
} from './camera-keyframe-policy.js';
import { redactVisionDescriptionForEgress } from './vision-description-safety.js';
import { DARK_SCENE_SALIENCE, isDarkScenePerception } from './dreaming.js';
import { DARK_SCENE_LUMA_THRESHOLD } from '../tools/vision/mean-luma.js';
import { VisionPresenceTracker, decideVisionAlert } from './vision-presence.js';
import {
  buildVisionCaption,
  defaultVisionDetailReformulator,
  type VisionDetailReformulator,
} from './vision-caption.js';

export interface VisionAnalysis {
  success: boolean;
  description?: string;
  imagePath?: string;
}

export interface VisionAnalyzer {
  /** Describe a scene. `imagePath` is the keyframe captured by the daemon. */
  analyze(prompt: string, imagePath?: string): Promise<VisionAnalysis>;
}

export interface VisionReactionOptions {
  /** Injectable analyzer (tests / custom). Defaults to the local-VLM analyzer. */
  analyzer?: VisionAnalyzer;
  debounceMs?: number;
  cwd?: string;
  now?: () => number;
  /** Presence fed by the person detector; defaults to a tracker on the same bus.
   *  An injected tracker is NOT fed here: its owner must observe the events. */
  presence?: VisionPresenceTracker;
  /** Detail reformulator for the caption; `null` disables it. Defaults to the
   *  local voice model under `CODEBUDDY_VISION_CAPTION_DETAIL=true` (vision-caption.ts). */
  reformulate?: VisionDetailReformulator | null;
  /** Household time zone override for the night window (tests). */
  timeZone?: string;
}

const DEFAULT_VISION_DEBOUNCE_MS = 8000;
const DEFAULT_VISION_ALERT_COOLDOWN_MS = 300_000;
const DEFAULT_VISION_ALERT_SIMILARITY = 0.6;
export const DEFAULT_VISION_MIN_LUMA = DARK_SCENE_LUMA_THRESHOLD;
export const DEFAULT_VISION_MAX_ANALYSES_PER_MIN = 4;

function configuredNumber(value: number | string | undefined): number {
  return typeof value === 'string' && !value.trim() ? Number.NaN : Number(value);
}

function resolveNonNegativeMs(
  value: number | string | undefined,
  fallback: number,
  label: string,
): number {
  const parsed = configuredNumber(value);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  if (value !== undefined) {
    logger.warn(`[vision] invalid ${label} ${JSON.stringify(value)}; using ${fallback}`);
  }
  return fallback;
}

function resolveSimilarityThreshold(value: string | undefined): number {
  const parsed = configuredNumber(value);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) return parsed;
  if (value !== undefined) {
    logger.warn(
      `[vision] invalid alert similarity ${JSON.stringify(value)}; using ${DEFAULT_VISION_ALERT_SIMILARITY}`,
    );
  }
  return DEFAULT_VISION_ALERT_SIMILARITY;
}

function resolveMaxAnalysesPerMinute(value: string | undefined): number {
  const parsed = configuredNumber(value);
  if (Number.isFinite(parsed) && parsed >= 0) return Math.min(60, Math.floor(parsed));
  if (value !== undefined) {
    logger.warn(
      `[vision] invalid max analyses per minute ${JSON.stringify(value)}; using ${DEFAULT_VISION_MAX_ANALYSES_PER_MIN}`,
    );
  }
  return DEFAULT_VISION_MAX_ANALYSES_PER_MIN;
}

export function shouldAllowVisionImageEndpoint(
  baseURL: string,
  remoteConsent = process.env.CODEBUDDY_VISION_REMOTE_IMAGE === 'true',
): boolean {
  try {
    const url = new URL(baseURL);
    const loopback = url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '[::1]';
    if (loopback) return url.protocol === 'http:' || url.protocol === 'https:';
    return remoteConsent && url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Default analyzer: describe a validated daemon keyframe with a local Ollama
 * vision model. It never re-captures: missing frames fail closed. */
async function defaultAnalyze(prompt: string, imagePath?: string): Promise<VisionAnalysis> {
  if (imagePath) {
    try {
      const baseURL = process.env.CODEBUDDY_VISION_BASE_URL || getOllamaV1BaseUrl();
      if (!shouldAllowVisionImageEndpoint(baseURL)) {
        logger.warn('[vision] refusing raw image egress to a non-loopback VLM endpoint');
        return { success: false, imagePath };
      }
      const { loadImageFromFile, buildMultimodalContent } = await import('../tools/image-input.js');
      const { CodeBuddyClient } = await import('../codebuddy/client.js');
      const img = await loadImageFromFile(imagePath);
      const content = buildMultimodalContent(prompt, [img]);
      const model = process.env.CODEBUDDY_VISION_MODEL || fallbackData.roleModels.vision;
      const client = new CodeBuddyClient(requireKeyForAddress(baseURL, 'vision', 'CODEBUDDY_VISION_API_KEY',
        { explicit: process.env.CODEBUDDY_VISION_API_KEY }), model, baseURL, { enableFallbacks: false });
      const resp = await client.chat([{ role: 'user', content } as never], []);
      const desc = (resp?.choices?.[0]?.message?.content ?? '').trim();
      return { success: Boolean(desc), description: desc, imagePath };
    } catch (err) {
      logger.warn(`[vision] local VLM analyze failed: ${err instanceof Error ? err.message : String(err)}`);
      return { success: false, imagePath };
    }
  }
  return { success: false };
}

/** Security invariant (pure + testable): the camera reaction may only be wired
 * when explicitly enabled AND a shared token is set — a crafted local frame can
 * trigger the analysis, so an unauthenticated bridge must not be able to. */
export function shouldWireVisionReaction(env: { camera?: string; token?: string }): boolean {
  return env.camera === 'true' && Boolean(env.token);
}

/** Word-overlap (Jaccard) between two scene descriptions, 0..1. Used to decide
 *  whether a new scene is "the same as last time" (→ suppress a duplicate alert). */
function sceneSimilarity(a: string, b: string): number {
  const toks = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const wa = toks(a);
  const wb = toks(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / (wa.size + wb.size - inter);
}

export function wireVisionReaction(options: VisionReactionOptions = {}): () => void {
  const bus = getGlobalEventBus();
  const debounceMs = resolveNonNegativeMs(
    options.debounceMs ?? process.env.CODEBUDDY_VISION_DEBOUNCE_MS,
    DEFAULT_VISION_DEBOUNCE_MS,
    'debounce',
  );
  const now = options.now ?? (() => Date.now());
  const analyzer: VisionAnalyzer = options.analyzer ?? { analyze: defaultAnalyze };
  const presence = options.presence ?? new VisionPresenceTracker({ now });
  const ownsPresence = !options.presence;
  const reformulate = options.reformulate === null
    ? undefined
    : options.reformulate ?? defaultVisionDetailReformulator();
  // Anti-spam: for a remote watch, only alert when the scene meaningfully CHANGES
  // vs the last alerted scene, or after a long cooldown (periodic refresh).
  const alertCooldownMs = resolveNonNegativeMs(
    process.env.CODEBUDDY_VISION_ALERT_COOLDOWN_MS,
    DEFAULT_VISION_ALERT_COOLDOWN_MS,
    'alert cooldown',
  );
  const alertSimThreshold = resolveSimilarityThreshold(process.env.CODEBUDDY_VISION_ALERT_SIM);
  const maxAnalysesPerMinute = resolveMaxAnalysesPerMinute(
    process.env.CODEBUDDY_VISION_MAX_ANALYSES_PER_MIN,
  );
  let lastAlertAt = Number.NEGATIVE_INFINITY;
  let lastAlertedDesc = '';
  let lastAt = Number.NEGATIVE_INFINITY;
  let inFlight = false;
  let disposed = false;
  let analysisStarts: number[] = [];

  const id = bus.on('sensory:perception', (evt: BaseEvent) => {
    const p = perceptionOf(evt);
    if (p.modality !== 'vision') return;
    if (ownsPresence) presence.observe(p.kind, p.payload);
    if (p.kind !== 'motion') return;
    const payload = (p.payload ?? {}) as {
      imagePath?: string;
      camera?: string;
      meanLuma?: unknown;
      motionScore?: unknown;
    };
    const meanLuma = typeof payload.meanLuma === 'number' && Number.isFinite(payload.meanLuma)
      ? payload.meanLuma
      : undefined;
    if (meanLuma !== undefined && meanLuma < DEFAULT_VISION_MIN_LUMA) {
      logger.info(`[vision] motion skipped (dark frame meanLuma=${meanLuma})`);
      return;
    }

    const t = now();
    if (t - lastAt < debounceMs) {
      logger.info('[vision] motion (debounced — analysis throttled)');
      return;
    }
    if (inFlight) return; // a prior analyze() (VLM, 1–10s) is still running
    analysisStarts = analysisStarts.filter(startedAt => t >= startedAt && t - startedAt < 60_000);
    if (analysisStarts.length >= maxAnalysesPerMinute) {
      logger.info(`[vision] motion skipped (analysis rate limit ${maxAnalysesPerMinute}/min)`);
      return;
    }
    lastAt = t;
    inFlight = true;

    void (async () => {
      try {
        const suppliedFrame = await safeCameraKeyframePath(payload.imagePath);
        if (payload.imagePath && !suppliedFrame) {
          logger.warn('[vision] rejected keyframe outside the configured camera spool');
          return;
        }
        analysisStarts.push(t);
        const res = await analyzer.analyze(
          'Décris la scène en une phrase courte : objets génériques et situation notable. Ne transcris aucun texte/OCR, nom, adresse, téléphone, identifiant, secret ou visage reconnu.',
          suppliedFrame,
        );
        if (disposed) return;
        if (!res.success) return;
        const desc = res.description?.trim();
        if (!desc) {
          logger.warn('[vision] analyzer reported success without a description; ignoring result');
          return;
        }
        const alertDescription = redactVisionDescriptionForEgress(desc, 900) ?? '';
        const frame = await safeCameraKeyframePath(res.imagePath ?? suppliedFrame);
        const scenePayload = {
          meanLuma: payload.meanLuma,
          motionScore: payload.motionScore,
        };
        const darkScene = isDarkScenePerception({
          modality: 'vision',
          kind: 'scene_described',
          payload: scenePayload,
        });
        // Publish perception before optional journaling/notification work. A
        // filesystem or channel failure must not make Lisa cognitively blind.
        const describedAt = now();
        bus.emit('sensory:perception', {
          source: 'sensory_motion_reaction',
          metadata: {
            modality: 'vision',
            kind: 'scene_described',
            tsMs: describedAt,
            salience: darkScene ? DARK_SCENE_SALIENCE : 150,
            payload: {
              camera: payload.camera,
              description: desc,
              confidence: 0.9,
              ...(payload.meanLuma !== undefined ? { meanLuma: payload.meanLuma } : {}),
              ...(payload.motionScore !== undefined ? { motionScore: payload.motionScore } : {}),
            },
          },
        });
        const { recordCompanionPercept } = await import('../companion/percepts.js');
        await recordCompanionPercept(
          {
            modality: 'vision',
            source: 'sensory_motion_reaction',
            summary: `Motion → ${desc}`,
            confidence: 0.9,
            payload: {
              description: desc,
              imagePath: frame,
              camera: payload.camera,
              ...(payload.meanLuma !== undefined ? { meanLuma: payload.meanLuma } : {}),
              ...(payload.motionScore !== undefined ? { motionScore: payload.motionScore } : {}),
            },
            tags: ['motion', 'camera', 'vision'],
          },
          options.cwd ? { cwd: options.cwd } : {},
        );
        logger.info(`[vision] motion analyzed → ${desc}`);
        // Presence is read NOW (after the 1–10 s VLM call), not at motion time.
        const seen = presence.snapshot();
        const gate = decideVisionAlert({
          presence: seen,
          now: now(),
          ...(options.timeZone ? { timeZone: options.timeZone } : {}),
        });
        if (!gate.send) {
          logger.info(`[vision] alert not sent (${gate.reason})`);
          return;
        }
        // Alert only on a meaningfully different scene OR after the cooldown.
        if (sceneSimilarity(desc, lastAlertedDesc) < alertSimThreshold || now() - lastAlertAt >= alertCooldownMs) {
          const caption = await buildVisionCaption({
            description: alertDescription,
            occupancy: seen.occupancy,
            ...(reformulate ? { reformulate } : {}),
          });
          if (disposed) return;
          if (reformulate) {
            logger.info(
              `[vision] caption reformulated in ${caption.reformulateMs} ms (detail ${caption.detailKept ? 'kept' : 'dropped'})`,
            );
          }
          const delivered = await sendTelegramAlert(`🎥 ${caption.text}`, telegramVisionPhotoPath(frame));
          if (delivered) {
            lastAlertAt = now();
            lastAlertedDesc = desc;
          } else if (
            process.env.CODEBUDDY_SENSORY_ALERT_TOKEN &&
            process.env.CODEBUDDY_SENSORY_ALERT_CHAT
          ) {
            logger.warn('[vision] Telegram alert was not delivered; cooldown not armed');
          }
        } else {
          logger.info('[vision] alert suppressed (scène similaire dans le cooldown)');
        }
      } catch (err) {
        logger.warn(`[vision] reaction failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        inFlight = false;
      }
    })();
  });

  return () => {
    disposed = true;
    bus.off(id);
  };
}
