/** Shared French number pronunciation, with no platform dependency. */
const SMALL_NUMBERS = [
  'zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf',
  'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize',
] as const;
const TENS = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'] as const;

function underHundred(value: number): string {
  if (value < SMALL_NUMBERS.length) return SMALL_NUMBERS[value] ?? '';
  if (value < 20) return `dix-${SMALL_NUMBERS[value - 10]}`;
  if (value < 70) {
    const tens = Math.floor(value / 10);
    const unit = value % 10;
    if (unit === 0) return TENS[tens] ?? '';
    return `${TENS[tens]}${unit === 1 ? ' et un' : `-${SMALL_NUMBERS[unit]}`}`;
  }
  if (value < 80) {
    const remainder = value - 60;
    return remainder === 11
      ? 'soixante et onze'
      : `soixante-${underHundred(remainder)}`;
  }
  const remainder = value - 80;
  if (remainder === 0) return 'quatre-vingts';
  return `quatre-vingt-${underHundred(remainder)}`;
}

/** Canonical French cardinal for the integer range supported by the TTS sanitizer. */
export function frenchIntegerToWords(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 9_999) return String(value);
  if (value < 100) return underHundred(value);
  if (value < 1_000) {
    const hundreds = Math.floor(value / 100);
    const remainder = value % 100;
    const head = hundreds === 1
      ? 'cent'
      : `${SMALL_NUMBERS[hundreds]} cent${remainder === 0 ? 's' : ''}`;
    return remainder === 0 ? head : `${head} ${underHundred(remainder)}`;
  }
  const thousands = Math.floor(value / 1_000);
  const remainder = value % 1_000;
  const head = thousands === 1 ? 'mille' : `${underHundred(thousands)} mille`;
  return remainder === 0 ? head : `${head} ${frenchIntegerToWords(remainder)}`;
}

/** Normalize the bounded numeric forms that French local voices pronounce inconsistently. */
export function normalizeFrenchNumbers(text: string): string {
  let output = text;
  output = output.replace(
    /\b(\d{1,2})\s*h\s*(\d{1,2})\b/giu,
    (match, hour: string, minute: string) => {
      const hourValue = Number(hour);
      const minuteValue = Number(minute);
      if (hourValue > 23 || minuteValue > 59) return match;
      return `${frenchIntegerToWords(hourValue)} heure${hourValue === 1 ? '' : 's'} ${frenchIntegerToWords(minuteValue)}`;
    },
  );
  output = output.replace(/\b1(?:er|re)\b/giu, (match) =>
    match.toLocaleLowerCase('fr-FR').endsWith('re') ? 'première' : 'premier');
  output = output.replace(/\b2(?:e|ème)\b/giu, 'deuxième');
  output = output.replace(/(?<![\d.,])(\d{1,4})\s*%/gu, (_match, digits: string) =>
    `${frenchIntegerToWords(Number(digits))} pour cent`);
  output = output.replace(/(?<![\d.,])(\d{1,4})(?!\d|[.,]\d)/gu, (_match, digits: string) =>
    frenchIntegerToWords(Number(digits)));
  return output;
}
