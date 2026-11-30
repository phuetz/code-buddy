/**
 * Internationalization (i18n) System
 *
 * Provides locale-aware string translation with parameter interpolation.
 * Supports 6 locales: en, fr, de, es, ja, zh.
 * Auto-detects locale from environment or config override.
 */

export type Locale = 'en' | 'fr' | 'de' | 'es' | 'ja' | 'zh';

export interface I18nStrings {
  // Common
  'common.yes': string;
  'common.no': string;
  'common.cancel': string;
  'common.confirm': string;
  'common.error': string;
  'common.success': string;
  'common.loading': string;
  'cli.unknown_command': string;
  'cli.command_suggestion': string;
  'confirmation.session': string;
  'confirmation.feedback_option': string;
  'confirmation.feedback_prompt': string;
  'confirmation.cancelled': string;
  'confirmation.cancelled_escape': string;
  'confirmation.request': string;
  'confirmation.proceed': string;
  'progress.input_tokens': string;
  'progress.local_prompt': string;
  'progress.prompt': string;
  'progress.response': string;
  // CLI
  'cli.welcome': string;
  'cli.goodbye': string;
  'cli.help': string;
  // Tools
  'tools.executing': string;
  'tools.completed': string;
  'tools.failed': string;
  // Errors
  'errors.api_error': string;
  'errors.rate_limit': string;
  'errors.auth_failed': string;
  'errors.timeout': string;
}

/** All locale string tables keyed by locale code */
const localeTables: Record<Locale, I18nStrings> = {} as Record<Locale, I18nStrings>;

/** Current active locale */
let currentLocale: Locale = 'en';

/** Whether auto-detection has already run */
let autoDetected = false;

/**
 * English strings (reference locale — always complete).
 */
const en: I18nStrings = {
  'cli.unknown_command': "Unknown command \"{command}\". See buddy --help.",
  'cli.command_suggestion': "Did you mean buddy {command}?",
  'confirmation.session': "Yes, and don't ask again this session",
  'confirmation.feedback_option': "No, with feedback (/deny <reason>)",
  'confirmation.feedback_prompt': "Enter a reason or /deny <reason>, then Enter. Esc to go back.",
  'confirmation.cancelled': "Operation cancelled by user",
  'confirmation.cancelled_escape': "Operation cancelled by user (pressed Escape)",
  'confirmation.request': "Requesting user confirmation",
  'confirmation.proceed': "Do you want to proceed with this operation?",
  'progress.input_tokens': " · ~{count} input tokens",
  'progress.local_prompt': "Evaluating local prompt",
  'progress.prompt': "Evaluating prompt",
  'progress.response': "Generating response",
  'common.yes': 'Yes',
  'common.no': 'No',
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.error': 'Error',
  'common.success': 'Success',
  'common.loading': 'Loading...',
  'cli.welcome': 'Welcome to Code Buddy!',
  'cli.goodbye': 'Goodbye!',
  'cli.help': 'Type /help to see available commands.',
  'tools.executing': 'Executing {tool}...',
  'tools.completed': '{tool} completed successfully.',
  'tools.failed': '{tool} failed: {error}',
  'errors.api_error': 'API error: {message}',
  'errors.rate_limit': 'Rate limit exceeded. Retrying in {seconds}s...',
  'errors.auth_failed': 'Authentication failed. Check your API key.',
  'errors.timeout': 'Request timed out after {seconds}s.',
};

/**
 * French strings (complete since user speaks French).
 */
const fr: I18nStrings = {
  'cli.unknown_command': "Commande inconnue « {command} ». Voir buddy --help.",
  'cli.command_suggestion': "Vouliez-vous dire buddy {command} ?",
  'confirmation.session': "Oui, et ne plus demander pendant cette session",
  'confirmation.feedback_option': "Non, avec un motif (/deny <motif>)",
  'confirmation.feedback_prompt': "Saisissez un motif ou /deny <motif>, puis Entrée. Échap pour revenir.",
  'confirmation.cancelled': "Opération annulée par l’utilisateur",
  'confirmation.cancelled_escape': "Opération annulée par l’utilisateur (Échap)",
  'confirmation.request': "Confirmation requise",
  'confirmation.proceed': "Voulez-vous poursuivre cette opération ?",
  'progress.input_tokens': " · ~{count} jetons en entrée",
  'progress.local_prompt': "Évaluation du prompt local",
  'progress.prompt': "Évaluation du prompt",
  'progress.response': "Génération de la réponse",
  'common.yes': 'Oui',
  'common.no': 'Non',
  'common.cancel': 'Annuler',
  'common.confirm': 'Confirmer',
  'common.error': 'Erreur',
  'common.success': 'Succes',
  'common.loading': 'Chargement...',
  'cli.welcome': 'Bienvenue dans Code Buddy !',
  'cli.goodbye': 'Au revoir !',
  'cli.help': 'Tapez /help pour voir les commandes disponibles.',
  'tools.executing': 'Execution de {tool}...',
  'tools.completed': '{tool} termine avec succes.',
  'tools.failed': '{tool} echoue : {error}',
  'errors.api_error': 'Erreur API : {message}',
  'errors.rate_limit': 'Limite de debit depassee. Nouvel essai dans {seconds}s...',
  'errors.auth_failed': 'Authentification echouee. Verifiez votre cle API.',
  'errors.timeout': 'Delai d\'attente depasse apres {seconds}s.',
};

// Register en and fr
localeTables.en = en;
localeTables.fr = fr;

/**
 * Stub locales — fall back to English for untranslated keys.
 */
const stubLocales: Locale[] = ['de', 'es', 'ja', 'zh'];
for (const loc of stubLocales) {
  // Create a proxy that falls back to English for any missing key
  localeTables[loc] = { ...en };
}

/**
 * Auto-detect locale from environment variables.
 * Priority: CODEBUDDY_LOCALE > LANG > LC_ALL > default 'en'
 */
function autoDetectLocale(): Locale {
  const envLocale =
    process.env.CODEBUDDY_LOCALE ||
    process.env.LANG ||
    process.env.LC_ALL ||
    '';

  const code = envLocale.toLowerCase().split(/[._-]/)[0];
  const supported: Locale[] = ['en', 'fr', 'de', 'es', 'ja', 'zh'];
  if (supported.includes(code as Locale)) {
    return code as Locale;
  }
  return 'en';
}

/**
 * Translate a key with optional parameter interpolation.
 *
 * Parameters use `{name}` syntax:
 *   t('tools.executing', { tool: 'grep' })  => "Executing grep..."
 */
export function t(key: keyof I18nStrings, params?: Record<string, string>): string {
  // Auto-detect on first use
  if (!autoDetected) {
    autoDetected = true;
    currentLocale = autoDetectLocale();
  }

  const table = localeTables[currentLocale] ?? localeTables.en;
  let value = table[key] ?? localeTables.en[key] ?? key;

  if (params) {
    for (const [paramKey, paramValue] of Object.entries(params)) {
      value = value.replace(new RegExp(`\\{${paramKey}\\}`, 'g'), paramValue);
    }
  }

  return value;
}

/**
 * Set the active locale.
 */
export function setLocale(locale: Locale): void {
  currentLocale = locale;
  autoDetected = true; // Prevent auto-detection from overriding
}

/**
 * Get the current active locale.
 */
export function getLocale(): Locale {
  if (!autoDetected) {
    autoDetected = true;
    currentLocale = autoDetectLocale();
  }
  return currentLocale;
}

/**
 * Check if a locale is supported.
 */
export function isLocaleSupported(locale: string): locale is Locale {
  return ['en', 'fr', 'de', 'es', 'ja', 'zh'].includes(locale);
}

/**
 * Get all supported locale codes.
 */
export function getSupportedLocales(): Locale[] {
  return ['en', 'fr', 'de', 'es', 'ja', 'zh'];
}

/**
 * Reset the i18n system (for testing).
 */
export function resetI18n(): void {
  currentLocale = 'en';
  autoDetected = false;
}

/** The CLI is English by default; explicit locale selection uses the same tables. */
export function initializeCliLocale(env: NodeJS.ProcessEnv = process.env): void {
  const locale = env.CODEBUDDY_LOCALE?.toLowerCase().split(/[._-]/)[0] ?? 'en';
  setLocale(isLocaleSupported(locale) ? locale : 'en');
}
