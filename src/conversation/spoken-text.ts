/** Deterministic transformations specific to French speech. No I/O or model call. */
import { frenchIntegerToWords } from './french-numbers.js';
import { outputPresentationConfig } from '../config/output-presentation.js';
export interface SpokenTextOptions { now?: Date; timeZone?: string; env?: Record<string, string | undefined> }

function numberWords(raw: string): string {
  const cleaned = raw.replace(/[\s\u00a0\u202f]/gu, '').replace(',', '.');
  const negative = cleaned.startsWith('-');
  const [integer = '0', decimal] = cleaned.replace(/^[+-]/u, '').split('.');
  return `${negative ? 'moins ' : ''}${frenchIntegerToWords(Number(integer))}${decimal ? ` virgule ${[...decimal].map((digit) => frenchIntegerToWords(Number(digit))).join(' ')}` : ''}`;
}
const NUMBER = '-?\\d+(?:[.,]\\d+)?';

function calendarDay(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function dayWords(iso: string, options: SpokenTextOptions): string {
  const config = outputPresentationConfig(options.env);
  const zone = options.timeZone ?? config.CODEBUDDY_OUTPUT_TIME_ZONE;
  const today = calendarDay(options.now ?? new Date(), zone);
  const date = new Date(`${iso}T12:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return iso;
  const next = new Date(`${today}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
  if (iso === today) return 'aujourd’hui';
  if (iso === next.toISOString().slice(0, 10)) return 'demain';
  const words = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', ...(iso.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}) }).format(date);
  return words.replace(/\d+/gu, numberWords);
}

function hourWords(hour: string, minute = '0'): string {
  const value = Number(hour);
  const head = value === 0 ? 'minuit' : value === 12 ? 'midi'
    : `${value === 1 ? 'une' : value === 21 ? 'vingt et une' : numberWords(hour)} heure${value === 1 ? '' : 's'}`;
  return head + (Number(minute) ? ` ${numberWords(minute)}` : '');
}

export function normalizeSpokenForms(text: string, options: SpokenTextOptions = {}): string {
  let out = text.replace(/\[\d+\]/gu, '').replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/giu, (url) => /[.!?]$/u.test(url) ? url.slice(-1) : '');
  out = out.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})\b/gu, (iso) => {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return iso;
    const zone = options.timeZone ?? outputPresentationConfig(options.env).CODEBUDDY_OUTPUT_TIME_ZONE;
    const clock = new Intl.DateTimeFormat('fr-FR', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
    return `${dayWords(calendarDay(date, zone), options)} à ${clock}`;
  });
  out = out.replace(/\b(?:(le)\s+)?(\d{4}-\d{2}-\d{2})\b/giu, (_all, article: string | undefined, iso: string) => {
    const day = dayWords(iso, options);
    if (article && (day === 'aujourd’hui' || day === 'demain')) {
      return article === 'Le' ? day[0]!.toUpperCase() + day.slice(1) : day;
    }
    return `${article ? article + ' ' : ''}${day}`;
  });
  out = out.replace(/\b([01]?\d|2[0-3])[:h]([0-5]\d)\b/giu, (_all, hour: string, minute: string) =>
    hourWords(hour, minute));
  out = out.replace(/\b([01]?\d|2[0-3])\s*h\b/giu, (_all, hour: string) => hourWords(hour));
  out = out.replace(new RegExp(`(?:\\b(entre)\\s+)?(${NUMBER})\\s*[–—-]\\s*(${NUMBER})`, 'giu'),
    (_all, between: string | undefined, low: string, high: string) => `${between ?? 'entre'} ${low} et ${high}`);
  out = out.replace(/(-?\d+(?:[\u00a0\u202f ]\d{3})*(?:[.,]\d{1,2})?)\s*(?:€|EUR\b)/gu, (_all, amount: string) => {
    const [euros = '0', cents] = amount.replace(/[\s\u00a0\u202f]/gu, '').split(/[.,]/u);
    const fraction = Number((cents ?? '').padEnd(2, '0'));
    return `${numberWords(euros)} euro${Number(euros) === 1 ? '' : 's'}${fraction ? ` et ${numberWords(String(fraction))} centime${fraction === 1 ? '' : 's'}` : ''}`;
  });
  out = out.replace(new RegExp(`(${NUMBER})\\s*°\\s*([CF])\\b`, 'giu'), (_all, digits: string, unit: string) =>
    `${digits} degré${Math.abs(Number(digits.replace(',', '.'))) === 1 ? '' : 's'}${unit.toUpperCase() === 'F' ? ' Fahrenheit' : ''}`);
  out = out.replace(/\bkm\s*\/\s*h\b/giu, 'kilomètres par heure').replace(/\bmph\b/giu, 'miles par heure');
  out = out.replace(/%/gu, ' pour cent');
  out = out.replace(/\(([^()]*)\)/gu, ', $1').replace(/\[([^\]]*)\]/gu, '$1');
  out = out.replace(/(?<![\p{L}\d])[-+]?\d+[.,]\d+(?!\d)/gu, numberWords);
  out = out.replace(/(?<![\p{L}\d])-\d+\b/gu, numberWords);
  out = out.replace(/^[\s|:–—=_-]{3,}$/gmu, '').replace(/\|/gu, ', ').replace(/[()]/gu, ' ');
  out = out.replace(/\s+([,.])/gu, '$1').replace(/,\s*,/gu, ',');
  return out;
}
