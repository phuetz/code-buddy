/**
 * YouTube caption fetch — the FREE, local-first first leg of the video-understanding
 * cascade. Pulls the creator/auto captions straight from YouTube's (unofficial)
 * timedtext endpoints via a tiny node lib, so a captioned video is understood with
 * zero transcription cost.
 *
 * Reality check: these endpoints are unofficial and IP-sensitive — reliable from a
 * residential IP, routinely blocked in a datacenter. So this NEVER throws: any
 * failure (no video id, no captions, network block, malformed payload) returns
 * `null`, and the orchestrator falls back to yt-dlp + local Whisper.
 *
 * @module tools/video/youtube-captions
 */

import { logger } from '../../utils/logger.js';

/** A raw caption cue, normalized to numbers. */
export interface Segment {
  text: string;
  /** Cue start in seconds. */
  start: number;
  /** Cue duration in seconds. */
  duration: number;
}

/** Shape of a cue as returned by `youtube-caption-extractor` (string fields). */
export interface RawSubtitle {
  start: string;
  dur: string;
  text: string;
}

/** Injectable caption fetcher (the lib's `getSubtitles`) — lets tests avoid the network. */
export type GetSubtitlesFn = (opts: { videoID: string; lang?: string }) => Promise<RawSubtitle[]>;

export interface YoutubeCaptionDeps {
  /** Override the caption fetcher. Default: lazy-loaded `youtube-caption-extractor`. */
  getSubtitles?: GetSubtitlesFn;
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be',
  'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);
const VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;

/** Id of one address, judged on its parsed host and never on a part of its text. */
function videoIdOfAddress(word: string): string | null {
  // Without a scheme the word must begin with the host: `videos/youtu.be/…` and
  // `/youtu.be/…` are files. `new URL` would drop leading slashes and turn `\\` into `/`.
  const hasScheme = /^https?:\/\//i.test(word);
  if (!hasScheme && (!/^[a-z0-9]/i.test(word) || word.includes('\\'))) return null;
  const address = hasScheme ? word : `https://${word}`;
  let url: URL;
  try { url = new URL(address); } catch { return null; }
  if (!YOUTUBE_HOSTS.has(url.hostname) || url.username || url.password || url.port) return null;
  // Nothing may follow the id: `youtu.be/<11 characters>/clip.mp4` is a file.
  const parts = url.pathname.split('/').filter(Boolean);
  const [first = '', second = ''] = parts;
  const [id, length] = url.hostname.endsWith('youtu.be') ? [first, 1]
    : first === 'watch' ? [url.searchParams.get('v') ?? '', 1]
      : ['embed', 'shorts', 'live', 'v'].includes(first) ? [second, 2] : ['', 0];
  if (parts.length !== length) return null;
  return VIDEO_ID.test(id) ? id : null;
}

/**
 * Id of the first YouTube address of a text: an address alone, or inside a pasted
 * sentence, Markdown included (`[title](address)`, `label:address`).
 */
function videoIdInText(text: string): string | null {
  for (const word of text.trim().split(/\s+|\]\(/)) {
    const id = videoIdOfAddress(word
      .replace(/^[("'«<[{`*“‘]+|[)"'»>\]},;.!?…`*”’]+$/g, '')
      .replace(/^[^\s/?=&]*:(?=https?:\/\/)/i, ''));
    if (id) return id;
  }
  return null;
}

/**
 * Extract the 11-char YouTube video id from the common URL shapes:
 * `youtube.com/watch?v=<id>`, `youtu.be/<id>`, `/embed/`, `/shorts/`, `/live/`,
 * `/v/`, or a bare id. Returns `null` when nothing matches.
 */
export function extractYoutubeVideoId(url: string): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return VIDEO_ID.test(trimmed) ? trimmed : videoIdInText(trimmed);
}

/** True when the whole text is one YouTube address, usable as it is. */
export function isYoutubeAddress(text: string): boolean {
  return !/\s/.test(text) && videoIdOfAddress(text) !== null;
}

/** True when the text holds a YouTube address. A file may too: see `resolveVideoSource`. */
export function isYoutubeUrl(url: string): boolean {
  return typeof url === 'string' && videoIdInText(url) !== null;
}

function toNumber(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Fetch YouTube captions for `url`, trying each language in `langs` (default
 * `['en', 'fr']`) until one yields cues. Returns normalized `Segment[]`, or `null`
 * when no captions are available / the endpoint is blocked / anything throws.
 * Never throws.
 */
export async function fetchYoutubeCaptions(
  url: string,
  langs: string[] = ['en', 'fr'],
  deps: YoutubeCaptionDeps = {},
): Promise<Segment[] | null> {
  const videoID = extractYoutubeVideoId(url);
  if (!videoID) {
    logger.debug(`[video] no YouTube video id in "${url}"`);
    return null;
  }

  let getSubtitles = deps.getSubtitles;
  if (!getSubtitles) {
    try {
      ({ getSubtitles } = await import('youtube-caption-extractor'));
    } catch (err) {
      logger.warn(`[video] youtube-caption-extractor unavailable: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // Try each requested language, then a lang-less call (default track), stopping at
  // the first non-empty result.
  const attempts = [...langs, undefined];
  for (const lang of attempts) {
    try {
      const raw = await getSubtitles(lang ? { videoID, lang } : { videoID });
      if (Array.isArray(raw) && raw.length > 0) {
        const segments = raw
          .filter((cue): cue is RawSubtitle => !!cue && typeof cue.text === 'string')
          .map((cue) => ({
            text: cue.text.replace(/\s+/g, ' ').trim(),
            start: toNumber(cue.start),
            duration: toNumber(cue.dur),
          }))
          .filter((cue) => cue.text.length > 0);
        if (segments.length > 0) {
          logger.info(`[video] fetched ${segments.length} caption cues for ${videoID}${lang ? ` (${lang})` : ''}`);
          return segments;
        }
      }
    } catch (err) {
      logger.debug(`[video] caption fetch failed (${videoID}${lang ? `, ${lang}` : ''}): ${err instanceof Error ? err.message : String(err)}`);
      // Try the next language / the default track.
    }
  }

  logger.info(`[video] no captions found for ${videoID}`);
  return null;
}
