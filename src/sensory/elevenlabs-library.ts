/**
 * ElevenLabs voice library — read-only lookup into the phrases already SYNTHESIZED
 * and PAID FOR in Lisa's real voice.
 *
 * Why this exists: `~/.codebuddy/tts-elevenlabs-permanent/` holds 6 400+ short
 * conversational replies ("Coucou. Je suis là.", "Je t'entends, on peut
 * ralentir.") in the ElevenLabs voice, each paid once and reusable for free.
 * MySoulmate and the phone assistant already consume it through symlinks — the
 * robot, which speaks every day, did not. This module closes that gap.
 *
 * It sits BEFORE synthesis on the speak hot path, so it follows the same contract
 * as {@link TtsCache}: **read-only, best-effort, never-throws**. Any failure —
 * missing index, corrupt JSON, deleted audio — returns `null` and the caller falls
 * back to its normal synthesis. It never writes, never deletes: those files were
 * paid for, and the shared library is not ours to prune.
 *
 * @module sensory/elevenlabs-library
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';

/** One synthesized phrase in the shared library. */
export interface VoiceLibraryEntry {
  /** Absolute path to the audio file (.wav or .mp3). */
  file: string;
  /** The exact text that was synthesized. */
  text: string;
  /** The voice descriptor recorded at synthesis time. */
  voice: string;
  /** Model id, absent on entries written before the identity key. */
  model?: string;
  /** ISO language code, absent on entries written before the identity key. */
  language?: string;
}

/** Optional selector. Omitted fields stay compatible with the historical index. */
export interface VoiceLibraryIdentity {
  voice?: string;
  model?: string;
  language?: string;
}

interface RawEntry {
  key?: string;
  text?: string;
  voice?: string;
  file?: string;
  model?: string;
  language?: string;
}

export interface VoiceLibraryOptions {
  /** Library directory (default ~/.codebuddy/tts-elevenlabs-permanent). */
  dir?: string;
  /** Skip the library entirely — for tests, or to force plain synthesis. */
  disabled?: boolean;
}

/**
 * Normalize a phrase for matching.
 *
 * Two phrases that a listener would hear as identical must match: the library was
 * built over months by different tools, so the same sentence can differ by a
 * trailing space, a curly vs straight apostrophe, or capitalization. We do NOT
 * strip accents or punctuation — "Oui." and "Oui !" are different deliveries, and
 * playing the wrong one would be worse than synthesizing fresh.
 */
export function normalizePhrase(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function blank(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * A TTS-cache voice is `elevenlabs:<id>:model=<id>:format=…` optionally
 * followed by `:language=<code>`. The id before `:model=` is the real voice.
 * Entries written before the model field existed keep that suffix in `voice`
 * and have no `model` property: reading it back is what stops a v2 clip from
 * being served as v4. The index file itself is not rewritten.
 */
export function splitPaidCacheVoice(voice: string | undefined | null): {
  voice: string;
  voiceStored: string;
  model: string;
  language: string;
  embedded: boolean;
} {
  const raw = (voice ?? '').trim();
  const lower = raw.toLowerCase();
  const modelAt = lower.indexOf(':model=');
  const languageAt = lower.indexOf(':language=');
  let voiceStored = raw;
  let model = '';
  let language = '';
  if (modelAt >= 0) {
    voiceStored = raw.slice(0, modelAt);
    const after = lower.slice(modelAt + ':model='.length);
    const end = after.indexOf(':');
    model = (end >= 0 ? after.slice(0, end) : after).trim();
  }
  if (languageAt >= 0) {
    const after = lower.slice(languageAt + ':language='.length);
    const end = after.indexOf(':');
    language = (end >= 0 ? after.slice(0, end) : after).trim();
  }
  return {
    voice: voiceStored.trim().toLowerCase(),
    voiceStored: voiceStored.trim(),
    model,
    language,
    embedded: modelAt >= 0,
  };
}

/**
 * The model embedded in a cache voice describes the bytes already paid for.
 * An explicit field fills only what that suffix does not say.
 */
export function effectiveLibraryIdentity(
  voice: string | undefined,
  model?: string,
  language?: string,
): { voice: string; voiceStored: string; model: string; language: string } {
  const split = splitPaidCacheVoice(voice);
  return {
    voice: split.embedded ? split.voice : blank(voice),
    voiceStored: split.embedded ? split.voiceStored : (voice ?? ''),
    model: split.model || blank(model),
    language: split.language || blank(language),
  };
}

/** phrase + voice + model + language. Empty model/language = historical entry. */
function identityKey(phrase: string, voice: string, model: string, language: string): string {
  return `${phrase}\u0000${voice}\u0000${model}\u0000${language}`;
}

/**
 * Read-only index over the paid ElevenLabs phrases.
 *
 * The index is loaded once, lazily, on first lookup — the speak path must not pay
 * for a 6 400-entry JSON parse until it actually asks for something.
 */
export class ElevenLabsVoiceLibrary {
  private readonly dir: string;
  private readonly disabled: boolean;
  private entries: VoiceLibraryEntry[] | null = null;
  /** Phrase → renditions. Built with the index so a lookup is not a scan of every row. */
  private byPhrase: Map<string, VoiceLibraryEntry[]> | null = null;
  private loadFailed = false;

  constructor(opts: VoiceLibraryOptions = {}) {
    this.dir =
      opts.dir ??
      process.env.CODEBUDDY_TTS_LIBRARY_DIR ??
      path.join(os.homedir(), '.codebuddy', 'tts-elevenlabs-permanent');
    this.disabled = opts.disabled ?? process.env.CODEBUDDY_TTS_LIBRARY === 'off';
  }

  /** Lazily parse `index.json`. Any failure disables the library for this process. */
  private load(): VoiceLibraryEntry[] | null {
    if (this.disabled || this.loadFailed) return null;
    if (this.entries) return this.entries;

    try {
      const parsed = readJsonAtomicSync<{ entries?: RawEntry[] } | RawEntry[] | null>(
        path.join(this.dir, 'index.json'),
        null,
        { isValid: (value): value is { entries?: RawEntry[] } | RawEntry[] => (
          Array.isArray(value) || Boolean(value && typeof value === 'object')
        ) },
      );
      if (!parsed) return null;
      const rawEntries = Array.isArray(parsed) ? parsed : (parsed.entries ?? []);
      const kept: VoiceLibraryEntry[] = [];
      const seen = new Set<string>();

      const byPhrase = new Map<string, VoiceLibraryEntry[]>();
      for (const entry of rawEntries) {
        if (!entry?.text || !entry.file) continue;
        const effective = effectiveLibraryIdentity(entry.voice, entry.model, entry.language);
        const phrase = normalizePhrase(entry.text);
        const key = identityKey(phrase, effective.voice, effective.model, effective.language);
        // First writer wins per identity. A later v4 or another voice is kept:
        // the historical bug dropped it because the key was the phrase alone.
        // The file is not rewritten. A model carried only in the cache voice
        // string is applied in memory, so a v2 clip is not served as v4.
        if (seen.has(key)) continue;
        seen.add(key);
        const keptEntry: VoiceLibraryEntry = {
          file: path.isAbsolute(entry.file) ? entry.file : path.join(this.dir, entry.file),
          text: entry.text,
          voice: effective.voiceStored,
          ...(effective.model ? { model: effective.model } : {}),
          ...(effective.language ? { language: effective.language } : {}),
        };
        kept.push(keptEntry);
        const bucket = byPhrase.get(phrase);
        if (bucket) bucket.push(keptEntry);
        else byPhrase.set(phrase, [keptEntry]);
      }

      this.byPhrase = byPhrase;
      this.entries = kept;
      logger.info(`[voice-library] ${kept.length} paid phrase(s) available from ${this.dir}`);
      return kept;
    } catch (err) {
      // Never throw on the speak path: a missing or corrupt library simply means
      // "synthesize normally", which is exactly today's behaviour.
      this.loadFailed = true;
      logger.warn(
        `[voice-library] unavailable, falling back to synthesis: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }

  /**
   * Find an already-paid recording of `text`, or `null` to synthesize normally.
   *
   * `identity.voice` may be a full TTS-cache voice (`elevenlabs:<id>:model=…`):
   * its model and language are read from it, and win over the explicit fields,
   * the same rule as for index rows. Without any identity (a local engine asks
   * for no paid voice) the first rendition of the phrase in index order is
   * returned, as before identities existed.
   *
   * The audio file is verified to still exist and be non-empty before being
   * returned — an index entry whose file was deleted must not silently hand back a
   * path that the player would fail on.
   */
  lookup(text: string, identity: VoiceLibraryIdentity = {}): VoiceLibraryEntry | null {
    if (!text?.trim()) return null;
    const index = this.load();
    if (!index) return null;

    const phrase = normalizePhrase(text);
    const wanted = effectiveLibraryIdentity(identity.voice, identity.model, identity.language);
    const { voice, model, language } = wanted;
    const phraseHits = this.byPhrase?.get(phrase) ?? [];
    const playable = (entry: VoiceLibraryEntry | undefined): VoiceLibraryEntry | null => {
      if (!entry) return null;
      try {
        if (fs.statSync(entry.file).size <= 0) return null;
      } catch {
        return null;
      }
      return entry;
    };
    if (!voice && !model && !language) return playable(phraseHits[0]);

    const pool = voice ? phraseHits.filter((entry) => blank(entry.voice) === voice) : phraseHits;
    const legacy = pool.filter((entry) => !entry.model && !entry.language);

    if (model || language) {
      const exact = pool.filter((entry) => (entry.model ?? '') === model && (entry.language ?? '') === language);
      if (exact.length === 1) return playable(exact[0]);
      if (exact.length > 1) return null;
      // One historical row (no model, no language) stays readable so asking for
      // the default flash model does not re-bill the existing library.
      if (legacy.length === 1) return playable(legacy[0]);
      return null;
    }
    if (pool.length === 1) return playable(pool[0]);
    if (legacy.length === 1) return playable(legacy[0]);
    return null;
  }

  /** Number of indexed renditions, or 0 when the library is unavailable. */
  size(): number {
    return this.load()?.length ?? 0;
  }

  /**
   * Return a **throwaway WAV copy** of the paid recording for `text`, or `null`.
   *
   * Two reasons this is not simply the library path:
   *
   * 1. **The caller unlinks what it plays.** `sayNow` deletes the file after
   *    playback — handing it a library path would erase an audio that was paid
   *    for. Copy-on-hit is the same contract as the TTS cache.
   * 2. **The player is `aplay`, which only reads WAV.** The library holds both
   *    `.wav` and `.mp3`; an mp3 is transcoded with ffmpeg. If ffmpeg is missing
   *    or fails we return `null` and the caller synthesizes normally — staying
   *    silent would be worse than not using the library.
   */
  copyForPlayback(text: string, tmpDir?: string, identity?: VoiceLibraryIdentity): string | null {
    const hit = this.lookup(text, identity);
    const playbackDir = tmpDir && tmpDir.length > 0 ? tmpDir : os.tmpdir();
    if (!hit) return null;

    const dest = path.join(playbackDir, `cb-voicelib-${process.pid}-${Date.now()}-${counter++}.wav`);
    try {
      if (path.extname(hit.file).toLowerCase() === '.wav') {
        fs.copyFileSync(hit.file, dest);
      } else {
        const res = spawnSync(
          process.env.CODEBUDDY_FFMPEG_BIN ?? 'ffmpeg',
          ['-y', '-v', 'error', '-i', hit.file, dest],
          { stdio: 'ignore', timeout: 15_000 },
        );
        if (res.status !== 0) throw new Error(`ffmpeg exit ${res.status}`);
      }
      if (fs.statSync(dest).size <= 0) throw new Error('empty copy');
      return dest;
    } catch (err) {
      try {
        fs.unlinkSync(dest);
      } catch {
        /* nothing to clean */
      }
      logger.warn(
        `[voice-library] could not prepare "${hit.text.slice(0, 40)}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }
}

let counter = 0;

let shared: ElevenLabsVoiceLibrary | null = null;

/** Process-wide library — the index is parsed once, then reused. */
export function getVoiceLibrary(): ElevenLabsVoiceLibrary {
  shared ??= new ElevenLabsVoiceLibrary();
  return shared;
}

/** Reset the shared instance (tests only). */
export function resetVoiceLibrary(): void {
  shared = null;
}

/** A voice descriptor that identifies a paid ElevenLabs rendition. */
export function isPaidElevenLabsVoice(voice: string | undefined): boolean {
  return Boolean(voice?.trim().toLowerCase().startsWith('elevenlabs:'));
}

/** How long a lock file may sit before it is treated as abandoned by a dead writer. */
const LOCK_STALE_MS = 10_000;

/**
 * Take an exclusive lock on the shared index, run `fn`, release.
 *
 * The index is read by three products (MySoulmate, the phone assistant, the robot)
 * and one of them updates it with a naive read-modify-write. A lock cannot fix that
 * writer from here, but it keeps OUR window closed and lets concurrent robot turns
 * queue instead of racing. Returns false when the lock could not be taken — the
 * caller then simply skips publishing, which costs a future re-synthesis and
 * nothing else.
 */
function withIndexLock(lockPath: string, fn: () => void): boolean {
  let fd: number | undefined;
  try {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch {
      // A lock left behind by a killed process must not block the library forever.
      const age = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (age < LOCK_STALE_MS) return false;
      fs.unlinkSync(lockPath);
      fd = fs.openSync(lockPath, 'wx');
    }
    fn();
    return true;
  } catch {
    return false;
  } finally {
    // Only the holder releases the lock. Unlinking it after a refused attempt
    // deleted ANOTHER writer's live lock and broke the mutual exclusion between
    // the robot, Telegram and the phone app (audit 2026-09-24, B7).
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* someone else cleaned it */
      }
    }
  }
}

/**
 * Publish a freshly PAID rendition into the shared library, so the other products
 * get it for free.
 *
 * Decision of 2026-08-16: a phrase in Lisa's ElevenLabs voice is a
 * cross-product asset, paid once and reused everywhere. Until now Code Buddy only
 * READ this library: everything the robot paid for landed in its private TTS cache
 * — which also evicts — and MySoulmate and the phone assistant never saw it.
 *
 * Append-only and conservative by design:
 * - an existing rendition (same phrase, voice, model and language) is never
 *   overwritten — those files were paid for. A different model or voice is a
 *   new rendition. Historical rows without model/language are left byte-for-byte;
 * - the index is written to a temp file and renamed, so a concurrent reader never
 *   sees a half-written 6 000-entry JSON;
 * - the text is stored whitespace-collapsed but CASE-PRESERVED, because MySoulmate's
 *   own lookup is case-sensitive — lowercasing here would hide the entry from it;
 * - every failure is swallowed: publishing is a bonus, never a reason to break speech.
 *
 * @returns the stored file path, or null when nothing was published.
 */
export function publishToVoiceLibrary(
  text: string,
  voice: string | undefined,
  srcFile: string,
  dir: string = process.env.CODEBUDDY_TTS_LIBRARY_DIR ??
    path.join(os.homedir(), '.codebuddy', 'tts-elevenlabs-permanent'),
  identity: VoiceLibraryIdentity = {},
): string | null {
  if (process.env.CODEBUDDY_TTS_LIBRARY_PUBLISH === 'off') return null;
  if (!isPaidElevenLabsVoice(voice)) return null;
  const canonical = text?.trim().replace(/\s+/g, ' ');
  if (!canonical) return null;

  const indexPath = path.join(dir, 'index.json');
  let published: string | null = null;

  const ok = withIndexLock(path.join(dir, 'index.lock'), () => {
    fs.mkdirSync(dir, { recursive: true });
    const parsed = readJsonAtomicSync<{ voice?: string; count?: number; entries?: RawEntry[] } | null>(
      indexPath,
      null,
      { isValid: (value): value is { voice?: string; count?: number; entries?: RawEntry[] } => (
        Boolean(value && typeof value === 'object' && !Array.isArray(value))
      ) },
    );
    if (!parsed && fs.existsSync(indexPath)) throw new Error('index unreadable — refusing to overwrite');
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const wanted = normalizePhrase(canonical);
    const effective = effectiveLibraryIdentity(voice, identity.model, identity.language);
    const model = effective.model;
    const language = effective.language;
    const voiceKey = effective.voice;
    const storedVoice = effective.voiceStored || voice;
    if (entries.some((entry) => {
      if (!entry?.text || normalizePhrase(entry.text ?? '') !== wanted) return false;
      const have = effectiveLibraryIdentity(entry.voice, entry.model, entry.language);
      return have.voice === voiceKey && have.model === model && have.language === language;
    })) return;

    // Hash the full phrase, not a prefix: the library's own naming truncates to the
    // first 16 characters of text, which would collide across similar openers.
    // Model and language join the hash only when set, so a legacy republish keeps
    // the historical file name. They are what stops v2 and v4 from sharing a file.
    const material = model || language
      ? `${wanted}\u0000${storedVoice}\u0000${model}\u0000${language}`
      : `${wanted}\u0000${storedVoice}`;
    const key = createHash('sha256').update(material).digest('hex').slice(0, 32);
    const file = `${key}${path.extname(srcFile).toLowerCase() || '.wav'}`;
    const dest = path.join(dir, file);
    if (!fs.existsSync(dest)) {
      const tmp = `${dest}.${process.pid}.tmp`;
      fs.copyFileSync(srcFile, tmp);
      if (fs.statSync(tmp).size <= 0) {
        fs.unlinkSync(tmp);
        throw new Error('refusing to publish an empty rendition');
      }
      fs.renameSync(tmp, dest);
    }

    entries.push({
      key,
      text: canonical,
      voice: storedVoice,
      file,
      ...(model ? { model } : {}),
      ...(language ? { language } : {}),
    });
    const next = { ...parsed, voice: parsed?.voice ?? storedVoice, count: entries.length, entries };
    writeJsonAtomicSync(indexPath, next, { mode: 0o600 });
    published = dest;
  });

  if (!ok) return null;
  if (published) {
    logger.info(`[voice-library] published a paid phrase for every product to reuse`);
    shared = null; // the in-process index must see it on the next lookup
  }
  return published;
}
