/**
 * Internationalization (i18n) System
 *
 * Provides locale-aware string translation with parameter interpolation.
 * Supports 6 locales: en, fr, de, es, ja, zh.
 * Auto-detects locale from environment or config override.
 */

export type Locale = 'en' | 'fr' | 'de' | 'es' | 'ja' | 'zh';

export interface I18nStrings {
  'models.primary': string;
  'models.fast': string;
  'models.companion': string;
  'models.reasoning': string;
  'models.models': string;
  'models.context': string;
  'models.output': string;
  'models.tools': string;
  'models.requested': string;
  'models.provider': string;
  'models.built_in': string;
  'models.fallback': string;
  'models.override': string;
  'models.discovered': string;
  'models.discovery': string;
  'models.setting': string;
  'models.shipped': string;
  'models.catalogue': string;
  'models.estimated': string;
  'models.safe': string;
  'models.served': string;
  'models.max_output': string;
  'models.price': string;
  'models.unknown': string;
  'models.per_million': string;
  'models.edit': string;
  'models.effective': string;
  'models.roles': string;
  'models.probe': string;
  'models.unavailable': string;
  'models.missing': string;
  'models.installed': string;
  'models.repair': string;
  'models.file': string;
  'models.absent': string;
  'models.invalidConfig': string;
  'models.undefined': string;
  'models.unrecognized': string;
  'models.parseFailed': string;
  'models.missingConfig': string;
  'models.missingPath': string;
  'models.unreadable': string;
  'models.openSection': string;
  'models.catalogueTable': string;
  'models.unknownKey': string;
  'models.replace': string;
  'models.unknownMode': string;
  'models.activeName': string;
  'models.pricePair': string;
  'models.rolesTable': string;
  'models.unsupportedRole': string;
  'models.roleName': string;
  'models.aliasTable': string;
  'models.aliasName': string;
  'models.aliasType': string;
  'models.aliasField': string;
  'models.aliasModel': string;
  'models.aliasProvider': string;
  'models.aliasAddress': string;
  'models.modelsTable': string;
  'models.modelTable': string;
  'models.profilesTable': string;
  'models.profileKeys': string;
  'models.profileName': string;
  'models.stringField': string;
  'models.booleanField': string;
  'models.modelId': string;
  'models.inputType': string;
  'models.unknownField': string;
  'models.via': string;
  'models.unknownModel': string;
  'models.missingProfile': string;
  'models.nonnegativeNumber': string;
  'models.circular': string;
  'models.emptyAlias': string;
  'models.longChain': string;
  'models.invalidProvider': string;
  'models.unknownTarget': string;
  'models.provided': string;
  'models.writing': string;
  'models.none': string;
  'models.profile': string;
  'models.nonnegativeInteger': string;
  'models.positiveInteger': string;
  'models.roleUnknown': string;
  'models.notListed': string;
  'models.roleProfile': string;
  'models.roleCycle': string;
  'models.roleMismatch': string;
  'models.stale': string;
  'models.notWritten': string;
  'models.offline': string;
  'models.invalidUrl': string;
  'models.tooLarge': string;
  'models.emptyCatalogue': string;
  'models.discoveryHttp': string;
  'models.invalidCatalogue': string;
  'models.invalidSchema': string;
  'models.invalidId': string;
  'models.noSubscription': string;
  'models.unverified': string;
  'models.notInstalled': string;
  'models.unreachable': string;
  'models.noModels': string;
  'models.noSuitable': string;
  'models.retryUse': string;
  'models.url': string;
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
  'models.primary': "primary",
  'models.fast': "fast",
  'models.companion': "companion",
  'models.reasoning': "reasoning",
  'models.models': "models",
  'models.context': "context",
  'models.output': "output",
  'models.tools': "tools",
  'models.requested': "requested",
  'models.provider': "provider",
  'models.built_in': "built-in",
  'models.fallback': "fallback",
  'models.override': "override",
  'models.discovered': "discovered",
  'models.discovery': "discovery",
  'models.setting': "setting",
  'models.shipped': "shipped table",
  'models.catalogue': "public catalog",
  'models.estimated': "estimated from {model}",
  'models.safe': "conservative fallback",
  'models.served': "served by",
  'models.max_output': "max output",
  'models.price': "price",
  'models.unknown': "unknown",
  'models.per_million': "per million",
  'models.edit': "edit in",
  'models.effective': "effective values",
  'models.roles': "Role defaults before per-call overrides.",
  'models.probe': "(checked at startup)",
  'models.unavailable': "(unavailable)",
  'models.missing': "Model \"{model}\" is unavailable. No other model was substituted.",
  'models.installed': "Installed",
  'models.repair': "Choose one with buddy provider model <name>.",
  'models.file': "File not found: {path}. Create it or omit --config.",
  'models.absent': "Unknown model \"{model}\". Define it in [models.<name>] or choose a known model. No other model is shown.",
  'models.invalidConfig': "Invalid model configuration. {detail}",
  'models.undefined': "No model is set in the command line, environment, profile, configuration, saved settings or detected provider.",
  'models.unrecognized': "No recognizable TOML keys in {source}. Use active_model = \"name\" or a [models.name] section.",
  'models.parseFailed': "Cannot parse TOML ({source}). {detail}. Correct the indicated line and retry.",
  'models.missingConfig': "File not found at {explicit}. Create it or unset CODEBUDDY_CONFIG to use the default file.",
  'models.missingPath': "File not found at {filePath}. Create it or remove the configured path.",
  'models.unreadable': "Cannot read {filePath} ({detail}). Check the file permissions and retry.",
  'models.openSection': "Unclosed section \"{trimmed}\" ({source}, line {line}). Close the bracket as in [catalogue].",
  'models.catalogueTable': "[catalogue] must be a table ({source}).",
  'models.unknownKey': "Unknown key \"{key}\" in [catalogue] ({source}). Only mode = \"merge\" is supported. Remove the key.",
  'models.replace': "Mode \"replace\" is unsupported ({source}). Use mode = \"merge\" to override only the fields you specify.",
  'models.unknownMode': "Unknown mode \"{mode}\" ({source}). Expected merge.",
  'models.activeName': "active_model must be a nonempty string ({source}).",
  'models.pricePair': "Supply both price_per_m_input and price_per_m_output for \"{id}\" ({source}) or remove the price.",
  'models.rolesTable': "[model_roles] must be a table ({source}).",
  'models.unsupportedRole': "Unsupported role \"{key}\" ({source}). Available roles are {roles}.",
  'models.roleName': "Role {key} needs a nonempty model name ({source}).",
  'models.aliasTable': "[model_aliases] must be a table ({source}).",
  'models.aliasName': "Alias \"{alias}\" needs a nonempty model name ({source}). Correct its target or remove the alias.",
  'models.aliasType': "Alias \"{alias}\" must be a model name or a table with model, provider and base_url ({source}).",
  'models.aliasField': "Unknown field \"{key}\" on alias \"{alias}\" ({source}). Use model, provider or base_url.",
  'models.aliasModel': "Alias \"{alias}\" needs a nonempty model name ({source}). Correct model or remove the alias.",
  'models.aliasProvider': "Alias \"{alias}\".provider must be a nonempty name ({source}).",
  'models.aliasAddress': "Alias \"{alias}\".base_url must be an HTTP or HTTPS URL ({source}).",
  'models.modelsTable': "[models] must be a table ({source}).",
  'models.modelTable': "Model \"{id}\" must be a table ({source}).",
  'models.profilesTable': "[profiles] must be a table ({source}).",
  'models.profileKeys': "Profile \"{name}\" uses unsupported fast_model or vision_model keys ({source}). Remove those keys and use active_model.",
  'models.profileName': "Profile \"{name}\" has an empty active_model ({source}). Provide a name or remove the key.",
  'models.stringField': "\"{id}\".{tomlKey} must be a nonempty string ({source}).",
  'models.booleanField': "\"{id}\".{tomlKey} must be true or false ({source}).",
  'models.modelId': "\"{id}\".model_id is unsupported ({source}). The built-in identifier stays in use. Remove model_id.",
  'models.inputType': "\"{id}\".input can contain only \"text\" and \"image\" ({source}).",
  'models.unknownField': "Unknown field \"{key}\" on model \"{id}\" ({source}). Remove the unused field.",
  'models.via': " (alias \"{requested}\")",
  'models.unknownModel': "Unknown model \"{model}\"{via} in {where}. Define it in [models.<name>] or correct the name. No other model is substituted.",
  'models.missingProfile': "Profile \"{profileName}\" does not exist. Built-in profiles include {builtins}. Define other profiles in [profiles.{profileName}].",
  'models.nonnegativeNumber': "{label} must be a nonnegative number",
  'models.circular': "Alias \"{requested}\" is circular ({chain}). Point it to a model.",
  'models.emptyAlias': "Alias \"{cursor}\" is empty. Choose a model or remove the line.",
  'models.longChain': "Alias chain for \"{requested}\" is too long ({chain}). Choose a known model.",
  'models.invalidProvider': "Alias \"{requested}\" cannot select provider \"{provider}\". The session keeps its provider.",
  'models.unknownTarget': "Alias \"{name}\" points to unknown model \"{target}\". Define it in [models.<name>] or correct the target.",
  'models.provided': "supplied text",
  'models.writing': "write",
  'models.none': "none",
  'models.profile': "profile",
  'models.nonnegativeInteger': "{label} must be a nonnegative integer",
  'models.positiveInteger': "{label} must be a positive integer",
  'models.roleUnknown': "Unknown role \"{role}\"",
  'models.notListed': "Configured model \"{model}\" is absent from the discovered catalog. Candidates include {candidates}. Keeping your choice.",
  'models.roleProfile': "Unknown model profile \"{profileName}\"",
  'models.roleCycle': "Model alias cycle for \"{configured}\"",
  'models.roleMismatch': "Role {name} requires {target} but the transport uses {provider}.",
  'models.stale': "Stale model cache ({provider}, {date}). Keeping offline choices. Run buddy models refresh {provider}.",
  'models.notWritten': "Catalog discovered but cache not written.",
  'models.offline': "Discovery unavailable. Keeping the current catalog.",
  'models.invalidUrl': "Catalogue URL must be HTTP(S), without credentials, query or fragment",
  'models.tooLarge': "Model catalogue too large",
  'models.emptyCatalogue': "Empty model catalogue",
  'models.discoveryHttp': "Model discovery HTTP {status}",
  'models.invalidCatalogue': "Invalid model catalogue",
  'models.invalidSchema': "Invalid model catalogue schema",
  'models.invalidId': "Invalid model identifier or capabilities",
  'models.noSubscription': "Subscription catalogue unavailable",
  'models.unverified': "Could not verify \"{requested}\" at {baseURL}. Check the server and its address.",
  'models.notInstalled': "\"{requested}\" is not listed by {provider}. Load it or choose an installed model.",
  'models.unreachable': "Could not reach {provider} at {baseURL}. Check the address and start the server.",
  'models.noModels': "No models at {baseURL}. Install or load a chat model.",
  'models.noSuitable': "No suitable model found. Choose an installed chat model explicitly with --model <name>.",
  'models.retryUse': "{problem} Retry with buddy provider use {provider}.",
  'models.url': "No catalog URL for {provider}. Use --base-url.",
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
  'models.primary': "principal",
  'models.fast': "rapide",
  'models.companion': "compagnon",
  'models.reasoning': "raisonnement",
  'models.models': "modèles",
  'models.context': "contexte",
  'models.output': "sortie",
  'models.tools': "outils",
  'models.requested': "demandé",
  'models.provider': "fournisseur",
  'models.built_in': "intégré",
  'models.fallback': "repli",
  'models.override': "surcharge",
  'models.discovered': "découvert",
  'models.discovery': "découverte",
  'models.setting': "réglage",
  'models.shipped': "table livrée",
  'models.catalogue': "catalogue public",
  'models.estimated': "estimé d’après {model}",
  'models.safe': "repli prudent",
  'models.served': "servi par",
  'models.max_output': "sortie maximale",
  'models.price': "prix",
  'models.unknown': "inconnu",
  'models.per_million': "par million",
  'models.edit': "à modifier dans",
  'models.effective': "valeurs retenues",
  'models.roles': "Défauts par rôle, hors options explicites d’appel.",
  'models.probe': "(vérifié au démarrage)",
  'models.unavailable': "(indisponible)",
  'models.missing': "Le modèle « {model} » est indisponible. Aucun autre modèle n’est utilisé à sa place.",
  'models.installed': "Installés",
  'models.repair': "Choisissez-en un avec buddy provider model <nom>.",
  'models.file': "Fichier introuvable : {path}. Créez-le ou retirez --config.",
  'models.absent': "« {model} » est inconnu du catalogue. Déclarez-le dans [models.<nom>] ou choisissez un nom connu. Aucun autre modèle n’est affiché à sa place.",
  'models.invalidConfig': "Configuration de modèle invalide : {detail}",
  'models.undefined': "aucun modèle n'est défini (ligne de commande, environnement, profil, configuration, réglage sauvé ou fournisseur détecté)",
  'models.unrecognized': "le fichier ne contient aucune clé TOML reconnaissable ({source}). Écrivez des clés du type active_model = \"nom\" ou des sections [models.nom].",
  'models.parseFailed': "analyse TOML impossible ({source}) : {detail}. Corrigez la ligne signalée et relancez.",
  'models.missingConfig': "fichier introuvable : {explicit}. Créez-le, ou retirez CODEBUDDY_CONFIG pour revenir au fichier par défaut.",
  'models.missingPath': "fichier introuvable : {filePath}. Créez-le, ou retirez le chemin de la configuration.",
  'models.unreadable': "lecture impossible de {filePath} ({detail}). Vérifiez les droits du fichier et relancez.",
  'models.openSection': "section non fermée « {trimmed} » ({source}, ligne {line}). Fermez le crochet, par exemple [catalogue].",
  'models.catalogueTable': "la section [catalogue] doit être une table ({source}).",
  'models.unknownKey': "clé « {key} » inconnue dans [catalogue] ({source}). Cette version ne lit que mode = \"merge\". Retirez la clé.",
  'models.replace': "mode « replace » n'est pas pris en charge dans cette version ({source}). Écrivez mode = \"merge\" : une entrée ne remplace que les champs qu'elle écrit.",
  'models.unknownMode': "mode « {mode} » inconnu (attendu : merge) ({source}).",
  'models.activeName': "active_model doit être une chaîne non vide ({source}).",
  'models.pricePair': "« {id} » : price_per_m_input et price_per_m_output doivent être écrits ensemble ({source}). Complétez les deux, ou retirez le prix.",
  'models.rolesTable': "la section [model_roles] doit être une table ({source}).",
  'models.unsupportedRole': "le rôle « {key} » n'est pas pris en charge ({source}). Rôles : {roles}.",
  'models.roleName': "le rôle {key} doit être un nom de modèle non vide ({source}).",
  'models.aliasTable': "la section [model_aliases] doit être une table ({source}).",
  'models.aliasName': "l'alias « {alias} » doit désigner un modèle non vide ({source}). Corrigez la cible, ou retirez l'alias.",
  'models.aliasType': "l'alias « {alias} » doit être un nom de modèle ou une table model, provider, base_url ({source}).",
  'models.aliasField': "champ inconnu « {key} » sur l'alias « {alias} » ({source}). Les champs lus sont model, provider et base_url.",
  'models.aliasModel': "l'alias « {alias} » doit désigner un modèle non vide ({source}). Corrigez model, ou retirez l'alias.",
  'models.aliasProvider': "l'alias « {alias} ».provider doit être un nom non vide ({source}).",
  'models.aliasAddress': "l'alias « {alias} ».base_url doit être une URL http ou https ({source}).",
  'models.modelsTable': "la section [models] doit être une table ({source}).",
  'models.modelTable': "le modèle « {id} » doit être une table ({source}).",
  'models.profilesTable': "la section [profiles] doit être une table ({source}).",
  'models.profileKeys': "le profil « {name} » utilise fast_model ou vision_model, qui ne sont pas pris en charge dans cette version ({source}). Seul active_model choisit un modèle. Retirez ces clés.",
  'models.profileName': "le profil « {name} » a un active_model vide ({source}). Donnez un nom, ou retirez la clé.",
  'models.stringField': "« {id} ».{tomlKey} doit être une chaîne non vide ({source}).",
  'models.booleanField': "« {id} ».{tomlKey} doit être true ou false ({source}).",
  'models.modelId': "« {id} ».model_id n'est pas pris en charge dans cette version ({source}). Le nom envoyé reste l'identifiant intégré. Retirez model_id.",
  'models.inputType': "« {id} ».input ne peut contenir que \"text\" et \"image\" ({source}).",
  'models.unknownField': "champ inconnu « {key} » sur le modèle « {id} » ({source}). Retirez-le : il n'est pas appliqué.",
  'models.via': " (alias « {requested} »)",
  'models.unknownModel': "« {model} »{via} est inconnu du catalogue. Source : {where}. Déclarez-le dans [models.<nom>], ou corrigez le nom. Aucun autre modèle n'est utilisé à sa place",
  'models.missingProfile': "le profil « {profileName} » n'existe pas. Profils intégrés : {builtins}. Les autres se déclarent dans [profiles.{profileName}].",
  'models.nonnegativeNumber': "{label} doit être un nombre positif ou nul",
  'models.circular': "l'alias « {requested} » est circulaire ({chain}). Une cible doit nommer un modèle connu, pas revenir sur un alias.",
  'models.emptyAlias': "l'alias « {cursor} » est vide. Donnez-lui un modèle, ou retirez la ligne.",
  'models.longChain': "l'alias « {requested} » forme une chaîne trop longue ({chain}). Une cible doit nommer un modèle connu.",
  'models.invalidProvider': "l'alias « {requested} » indique le fournisseur « {provider} », qui ne peut pas être choisi par un alias. La session ne change pas de fournisseur en silence.",
  'models.unknownTarget': "l'alias « {name} » désigne « {target} », qui est inconnu du catalogue. Déclarez-le dans [models.<nom>], ou corrigez la cible.",
  'models.provided': "texte fourni",
  'models.writing': "écriture",
  'models.none': "aucun",
  'models.profile': "profil",
  'models.nonnegativeInteger': "{label} doit être un entier positif ou nul",
  'models.positiveInteger': "{label} doit être un entier strictement positif",
  'models.roleUnknown': "Rôle inconnu : {role}",
  'models.notListed': "Modèle configuré « {model} » absent du catalogue découvert ; candidats : {candidates}. Choix conservé.",
  'models.roleProfile': "Profil de modèles inconnu : {profileName}",
  'models.roleCycle': "Cycle d'alias modèle : {configured}",
  'models.roleMismatch': "Le rôle {name} demande {target}, mais le transport est {provider}.",
  'models.stale': "Cache modèles périmé ({provider}, {date}) ; choix conservés sans réseau. Lancez buddy models refresh {provider}.",
  'models.notWritten': "Catalogue découvert, cache non écrit.",
  'models.offline': "Découverte indisponible ; catalogue conservé.",
  'models.invalidUrl': "L’URL du catalogue doit utiliser HTTP(S), sans identifiants, paramètres ni fragment.",
  'models.tooLarge': "Catalogue de modèles trop volumineux",
  'models.emptyCatalogue': "Catalogue de modèles vide",
  'models.discoveryHttp': "Découverte des modèles, erreur HTTP {status}",
  'models.invalidCatalogue': "Catalogue de modèles invalide",
  'models.invalidSchema': "Structure du catalogue de modèles invalide",
  'models.invalidId': "Identifiant ou capacités du modèle invalides",
  'models.noSubscription': "Catalogue de l’abonnement indisponible",
  'models.unverified': "Impossible de vérifier « {requested} » sur {baseURL}. Vérifiez le serveur et son adresse.",
  'models.notInstalled': "« {requested} » est absent de la liste de {provider}. Chargez-le ou choisissez un modèle installé.",
  'models.unreachable': "Impossible de joindre {provider} sur {baseURL}. Vérifiez l’adresse et démarrez le serveur.",
  'models.noModels': "Aucun modèle sur {baseURL}. Installez ou chargez un modèle de dialogue.",
  'models.noSuitable': "Aucun modèle adapté. Choisissez un modèle installé avec --model <nom>.",
  'models.retryUse': "{problem} Réessayez avec buddy provider use {provider}.",
  'models.url': "URL de catalogue non configurée pour {provider}. Utilisez --base-url.",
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
 * Translate a key with optional parameter interpolation.
 *
 * Parameters use `{name}` syntax:
 *   t('tools.executing', { tool: 'grep' })  => "Executing grep..."
 */
export function t(key: keyof I18nStrings, params?: Record<string, string>): string {
  // Auto-detect on first use
  if (!autoDetected) initializeCliLocale();

  const table = localeTables[currentLocale] ?? localeTables.en;
  let value = table[key] ?? localeTables.en[key] ?? key;

  if (params) {
    value = value.replace(/\{(\w+)\}/g, (token, name) => Object.hasOwn(params, name) ? params[name]! : token);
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
  if (!autoDetected) initializeCliLocale();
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
