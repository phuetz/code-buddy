import { guardedModelFetch } from '../providers/model-egress.js';
/**
 * Vision caption — the French, short, sober Telegram line for a camera motion.
 *
 * The local VLM (moondream) answers in English, at length, and invents
 * (a second person, scattered books, the kind of room). So the caption is
 * built in two layers:
 *  1. a deterministic base sentence from FACTS: the person detector's headcount
 *     and a coarse subject read from the VLM text (person / animal / light);
 *  2. an optional detail sentence (opt-in `CODEBUDDY_VISION_CAPTION_DETAIL=true`),
 *     reformulated in French by the local conversation model already configured
 *     for the voice, then filtered hard. Any doubt drops the detail: the base
 *     sentence alone is always true. Off by default: on the 21 descriptions of
 *     the night of 20/10, about a third of the kept details still relayed a VLM
 *     invention (eating, writing) that no text filter can see.
 *
 * Never-throws; the reformulator is injectable for tests.
 *
 * @module sensory/vision-caption
 */
import { logger } from '../utils/logger.js';

export type VisionSubject = 'person' | 'animal' | 'light' | 'unknown';

/** Coarse subject of an (English or French) VLM description. */
export function visionSubjectOf(description: string): VisionSubject {
  const d = description.toLowerCase();
  if (
    /\b(man|men|woman|women|person|people|persons|boy|girl|child|children|kid|someone|individual|human|guy|lady|homme|hommes|femme|femmes|personne|personnes|enfant|quelqu['’]un)\b/.test(
      d
    )
  ) {
    return 'person';
  }
  if (
    /\b(cat|cats|dog|dogs|kitten|puppy|pet|bird|animal|animals|chat|chien|chiot|oiseau)\b/.test(d)
  )
    return 'animal';
  if (
    /\b(light|lights|lamp|shadow|shadows|silhouette|glow|bright|dark|darkness|lumière|ombre|lampe)\b/.test(
      d
    )
  ) {
    return 'light';
  }
  return 'unknown';
}

const COUNT_WORDS = ['', 'une', 'Deux', 'Trois', 'Quatre', 'Cinq', 'Six', 'Sept', 'Huit'];

/** One true sentence from the detector headcount (authoritative) and the VLM subject. */
export function baseVisionCaption(input: { subject: VisionSubject; occupancy: number }): string {
  const n = input.occupancy;
  if (n >= 2) return `${COUNT_WORDS[n] ?? String(n)} personnes bougent devant la caméra.`;
  if (n === 1) return 'Quelqu’un bouge devant la caméra.';
  switch (input.subject) {
    case 'person':
      return 'Du mouvement devant la caméra, peut-être une personne.';
    case 'animal':
      return 'Un animal bouge devant la caméra.';
    case 'light':
      return 'La lumière a changé devant la caméra.';
    default:
      return 'Du mouvement devant la caméra.';
  }
}

const ENGLISH =
  /\b(the|is|are|and|with|his|her|their|while|of|using|looking|holding|at|image|picture|shows|appears|man|woman|people|room)\b/i;
/** Hypotheses, moods, décor, objects lying around, rooms: the usual VLM inventions. */
const DOUBTFUL =
  /(sembl|probabl|peut[- ]?être|sans doute|apparemment|vraisemblabl|on dirait|pens|réfléchi|songe|concentr|contempl|sourire|sourit|triste|inquiet|fâché|colère|éparpill|dispers|encombr|désordre|en vrac|livre|pièce|salon|cuisine|bureau|chambre|salle|maison|fenêtre|mur|plafond|image|photo|cam[ée]ra|arrière[- ]plan|décor)/i;
/** Any claim about how many people there are. Allowed only when the detector sees ≥ 2. */
const MANY_PEOPLE =
  /\b(deux|trois|quatre|plusieurs|autres?|seconde?|ensemble|groupe|gens|hommes|femmes|personnes|eux|elles|ils)\b/i;
const MAX_DETAIL_CHARS = 90;

/** Keep a reformulated detail only if it is one short, French, factual sentence. */
export function guardVisionDetail(raw: string | undefined, occupancy: number): string | undefined {
  if (!raw) return undefined;
  let s = raw
    .replace(/[«»"“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || /^rien\.?$/i.test(s)) return undefined;
  const first = s.match(/^[^.!?]*[.!?]?/)?.[0]?.trim() ?? '';
  if (!first || first.length !== s.length) return undefined; // more than one sentence → drop
  s = first;
  if (s.length > MAX_DETAIL_CHARS) return undefined;
  if (s.split(' ').length < 2) return undefined;
  if (/\d/.test(s) || ENGLISH.test(s) || DOUBTFUL.test(s)) return undefined;
  if (occupancy < 2 && MANY_PEOPLE.test(s)) return undefined;
  if (!/[.!?]$/.test(s)) s += '.';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type VisionDetailReformulator = (input: {
  description: string;
  occupancy: number;
}) => Promise<string | undefined>;

export const VISION_REFORMULATE_TIMEOUT_MS = 8000;

const REFORMULATE_SYSTEM = [
  'Tu reçois la description, souvent en anglais et souvent fausse, d’une image de caméra de surveillance.',
  'Réponds en français par UNE seule phrase de 10 mots au plus, qui dit seulement ce que fait la personne ou ce qui bouge.',
  'Interdit : le décor, les objets, les vêtements, la pièce, le nombre de personnes, les suppositions.',
  'Si aucune action n’est claire, réponds exactement : RIEN',
].join(' ');

function isLoopbackUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Default reformulator: opt-in `CODEBUDDY_VISION_CAPTION_DETAIL=true`, then the
 * local conversation model already configured for the voice
 * (`CODEBUDDY_SENSORY_SPEAK_MODEL` at `CODEBUDDY_SENSORY_SPEAK_BASE_URL`).
 * Loopback only; otherwise no detail (the base caption stands alone).
 */
export function defaultVisionDetailReformulator(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): VisionDetailReformulator | undefined {
  if (env.CODEBUDDY_VISION_CAPTION_DETAIL?.trim().toLowerCase() !== 'true') return undefined;
  const model = env.CODEBUDDY_SENSORY_SPEAK_MODEL?.trim();
  const base = env.CODEBUDDY_SENSORY_SPEAK_BASE_URL?.trim().replace(/\/+$/, '');
  if (!model || model === 'auto' || !base || !isLoopbackUrl(base)) return undefined;
  return async ({ description }) => {
    const res = await guardedModelFetch(fetchImpl)(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 40,
        messages: [
          { role: 'system', content: REFORMULATE_SYSTEM },
          { role: 'user', content: description },
        ],
      }),
      signal: AbortSignal.timeout(VISION_REFORMULATE_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = json.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : undefined;
  };
}

export interface VisionCaption {
  text: string;
  /** Time spent in the reformulation step (0 when skipped). */
  reformulateMs: number;
  detailKept: boolean;
}

/** Build the Telegram line: base sentence + at most one guarded detail sentence. */
export async function buildVisionCaption(input: {
  description: string;
  occupancy: number;
  reformulate?: VisionDetailReformulator;
  now?: () => number;
}): Promise<VisionCaption> {
  const now = input.now ?? (() => Date.now());
  const base = baseVisionCaption({
    subject: visionSubjectOf(input.description),
    occupancy: input.occupancy,
  });
  if (!input.reformulate) return { text: base, reformulateMs: 0, detailKept: false };
  const started = now();
  let detail: string | undefined;
  try {
    detail = guardVisionDetail(
      await input.reformulate({ description: input.description, occupancy: input.occupancy }),
      input.occupancy
    );
  } catch (err) {
    logger.info(
      `[vision] caption detail skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const reformulateMs = Math.max(0, now() - started);
  return { text: detail ? `${base} ${detail}` : base, reformulateMs, detailKept: Boolean(detail) };
}
