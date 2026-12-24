/**
 * Garde des données privées dans les fichiers suivis, y compris cette garde.
 * Les motifs sensibles sont assemblés ; les exemples utilisent des témoins neutres.
 */
import { describe, it, expect } from 'vitest';
import { join } from 'path';
import { fileURLToPath } from 'node:url';
import { readTrackedFileView, trackedTextFiles } from '../helpers/tracked-text-files.js';
import { FORBIDDEN_PERSONAL_PATTERNS } from '../../src/security/pack-contents-policy.js';
import { privacyReviewVariants } from '../helpers/privacy-review-fixtures.js';

const RACINE = fileURLToPath(new URL('../../', import.meta.url));

/** Ce qui identifie la situation personnelle ou l'infrastructure privée de l'auteur. */
const CHEMIN_HOME_AUTEUR = ['/', 'home', '/', 'pat', 'rice'].join('');
const CHEMIN_DATA_AUTEUR = ['/', 'data', '/', 'pat', 'rice'].join('');
const CHEMIN_USERS_WIN = ['c:/users/', 'patri'].join('');
const CHEMIN_USERS_WIN_BSLASH = ['c:\\users\\', 'patri'].join('');
const DEPOT_PASSATION = ['claude', '-et-', 'patrice'].join('');
const MOTEUR_EXPLORER_PRIVE = ['gitnexus', '-rs'].join('');
const OUTIL_EDITORIAL_PRIVE = ['pub', 'commander'].join('');
const MACHINE_AUTEUR = ['minis', 'tar'].join('');

/**
 * PRIV3 — dossiers de travail privés référencés comme chemins dans la
 * documentation (brouillons, dépôt de formation, ancien nom du dépôt de
 * passation). Le contenu de ces espaces n'entre pas dans ce dépôt public.
 */
const ESPACE_BROUILLONS_PRIVE = ['vitrine', '-drafts'].join('');
const DEPOT_FORMATION_PRIVE = ['formation', '-lisa-', 'ia'].join('');
const DEPOT_PASSATION_ANCIEN_NOM = ['private', '-handover-', 'repo'].join('');

/**
 * PRIV2 — motifs à forme variable, qu'une simple sous-chaîne ne peut pas décrire.
 *
 * Les octets sont assemblés par concaténation : ce fichier ne doit pas contenir
 * lui-même une adresse privée écrite en clair.
 */
const OCTET = ['(?:25[0-5]', '2[0-4]\\d', '1\\d\\d', '[1-9]?\\d)'].join('|');
const AVANT = '(?<![\\w.])';
const APRES = '(?![\\w.])';

/** RFC 1918 /16 — le LAN domestique. `127.0.0.1` n'appartient à aucune de ces plages. */
const RE_IP_LAN_16 = new RegExp(
  AVANT + ['192', '168'].join('\\.') + '\\.' + OCTET + '\\.' + OCTET + APRES,
);
/** RFC 1918 /8. Quatre octets exigés : un numéro de version `10.2.3` ne matche pas. */
const RE_IP_LAN_8 = new RegExp(
  AVANT + '10\\.' + OCTET + '\\.' + OCTET + '\\.' + OCTET + APRES,
);
/** RFC 6598 — plage partagée /10 — l'espace partagé qu'utilisent les réseaux maillés. */
const RE_IP_MAILLEE = new RegExp(
  AVANT + '100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.' + OCTET + '\\.' + OCTET + APRES,
);
/**
 * Même couverture pour les identifiants de pair dérivés, où les points sont
 * remplacés par des tirets. Le début accepte un préfixe de type `peer-`, mais
 * la fin refuse une continuation alphanumérique, pointée ou tiretée.
 */
const RE_IP_PRIVEE_TIRETEE = new RegExp(
  AVANT +
    '(?:' +
    [
      ['192', '168', OCTET, OCTET].join('-'),
      ['10', OCTET, OCTET, OCTET].join('-'),
      ['172', '(?:1[6-9]|2[0-9]|3[01])', OCTET, OCTET].join('-'),
      ['100', '(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])', OCTET, OCTET].join('-'),
    ].join('|') +
    ')(?![\\w.-])',
);
/**
 * Identifiant de projet du service vidéo tiers écrit en dur. On n'interdit pas
 * tout UUID (le dépôt en contient légitimement) mais l'UUID posé DANS un contexte
 * de projet Flow : une URL de projet, ou l'affectation de la constante.
 */
/**
 * Persona privée (décision de l'auteur, 31/10/2026 : jamais dans un produit).
 * Mot entier, insensible à la casse : la vue balayée est déjà en minuscules.
 */
const RE_PERSONA_PRIVEE = new RegExp('\\b' + ['ja', 'de'].join('') + '\\b', 'i');
const RE_UUID_PROJET_FLOW = new RegExp(
  '(?:' + ['flow', 'project'].join('\\/') + '\\/|' +
    ['FLOW', '_PROJECT', '_ID'].join('') + '\\s*[=:]\\s*[\'"])' +
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  'i',
);

/**
 * Fichiers où une adresse privée est le SUJET : ils prouvent qu'une adresse de
 * plage privée est refusée (SSRF, origines de développement, boucle locale,
 * proxys de confiance) ou définissent ces plages. Une adresse de documentation
 * RFC 5737 est PUBLIQUE : l'y substituer inverserait l'assertion et détruirait
 * le pouvoir de détection. La liste est CLOSE — un fichier neuf portant une
 * adresse privée rougit et impose une décision consciente.
 */
const FICHIERS_PLAGES_PRIVEES = new Set([
  // Définitions de plages
  'src/security/ssrf-guard.ts',
  'scripts/gpuNode/generate-krea2-identity-dataset.ts',
  // Faux positif assumé : numéro de version d'un moteur JS à quatre segments
  'tests/unit/performance-benchmarks.test.ts',
  // Tests dont l'objet est le refus / la classification d'une adresse privée
  'cowork/tests/session-intelligence.test.ts',
  'tests/bash/command-validator-security-regression.test.ts',
  'tests/browser-automation/navigate-ssrf.test.ts',
  'tests/channels/webchat.test.ts',
  'tests/cognition/voice-specialists.test.ts',
  'tests/config/config-resolver.test.ts',
  'tests/daemon/autonomy-bench-candidates.test.ts',
  'tests/features/tailscale-dashboard-nodes.test.ts',
  'tests/fleet/capability-registry.test.ts',
  'tests/gateway/tls-pairing.test.ts',
  'tests/media/comfy-health-supervisor.test.ts',
  'tests/providers/active-llm-model-pool.test.ts',
  'tests/providers/turboquant-provider.test.ts',
  'tests/scripts/gpuNode/generate-krea2-identity-dataset.test.ts',
  'tests/security/dev-origins.test.ts',
  'tests/security/gk21-dev-origins-loud.test.ts',
  'tests/security/security-audit.test.ts',
  'tests/sensory/gk20-rules-contracts.test.ts',
  'tests/sensory/webhook-ssrf.test.ts',
  'tests/server/anonymous-tools-local-only.test.ts',
  'tests/server/exposure-diagnostic.test.ts',
  'tests/server/mobile.test.ts',
  'tests/tools/app-server-real.test.ts',
  'tests/tools/bash-tool.test.ts',
  'tests/tools/camera-analyze.test.ts',
  'tests/tools/gpu-media-worker.test.ts',
  'tests/unit/browser-tool.test.ts',
  'tests/unit/device-transports.test.ts',
  'tests/unit/rest-server.test.ts',
  'tests/unit/ws-origin-hardening.test.ts',
  // Fixture PRIV3 : isole le préfixe maillé littéral de son sur-recouvrement
  // avec la plage régex ip-maillee (73 ∈ 64-127) — le sujet de ce témoin EST
  // l'adresse privée, comme les autres fichiers de cette liste.
  'fixtures/mesh-prefix-author.md',
]);

const MOTIFS_REGEX = [
  { nom: 'ip-lan-16', regex: RE_IP_LAN_16, exempte: FICHIERS_PLAGES_PRIVEES },
  { nom: 'ip-lan-8', regex: RE_IP_LAN_8, exempte: FICHIERS_PLAGES_PRIVEES },
  { nom: 'ip-maillee', regex: RE_IP_MAILLEE, exempte: FICHIERS_PLAGES_PRIVEES },
  { nom: 'ip-privee-tiretee', regex: RE_IP_PRIVEE_TIRETEE, exempte: FICHIERS_PLAGES_PRIVEES },
  { nom: 'uuid-projet-video', regex: RE_UUID_PROJET_FLOW, exempte: new Set<string>() },
  { nom: 'persona-privee', regex: RE_PERSONA_PRIVEE, exempte: new Set<string>() },
] as const;

const INTERDITS = [...new Set([
  ...FORBIDDEN_PERSONAL_PATTERNS,
  ['france', ' travail'].join(''),
  ['pôle', ' emploi'].join(''),
  ['pole', ' emploi'].join(''),
  ['assurance', ' chômage'].join(''),
  ['assurance', ' chomage'].join(''),
  ['cumul', ' are'].join(''),
  ["demandeur", " d’emploi"].join(''),
  ["demandeur", " d'emploi"].join(''),
  ['100', '73', ''].join('.'),
  ['dark', 'star'].join(''),
  CHEMIN_HOME_AUTEUR,
  CHEMIN_DATA_AUTEUR,
  CHEMIN_USERS_WIN,
  CHEMIN_USERS_WIN_BSLASH,
  DEPOT_PASSATION,
  MOTEUR_EXPLORER_PRIVE,
  OUTIL_EDITORIAL_PRIVE,
  MACHINE_AUTEUR,
  ESPACE_BROUILLONS_PRIVE,
  DEPOT_FORMATION_PRIVE,
  DEPOT_PASSATION_ANCIEN_NOM,
])];



/**
 * L'outil éditorial tiers est un pont MCP du produit : identifiant de serveur,
 * skill bundlée, CLI `campaign`. On ne peut pas renommer ces fichiers (lanes en vol).
 * Le terme reste interdit partout ailleurs — docs, rapports, chemins de home.
 */
const FICHIERS_PONT_EDITORIAL = new Set([
  '.codebuddy/mcp.json',
  'src/commands/campaign.ts',
  'src/index.ts',
  'cowork/src/main/mcp/codebuddy-mcp-import.ts',
  'cowork/tests/agentbase-panel.test.tsx',
  'cowork/tests/codebuddy-mcp-import.test.ts',
  'tests/commands/campaign.test.ts',
  'tests/commands/skills-list-bundled-hint.test.ts',
  'tests/mcp/profiles.test.ts',
  'tests/mcp/prompt-footprint.test.ts',
  'tests/skills/bundled-skills-loading.test.ts',
  'tests/unit/mcp.test.ts',
]);

function termeApplicable(fichier: string, terme: string): boolean {
  if (terme !== OUTIL_EDITORIAL_PRIVE) return true;
  if (fichier.toLowerCase().includes(OUTIL_EDITORIAL_PRIVE)) return false;
  if (FICHIERS_PONT_EDITORIAL.has(fichier)) return false;
  return true;
}

function detecterMotifsInterdits(
  fichier: string, contenu: string, interdits: readonly string[] = INTERDITS,
): string[] {
  const trouves = interdits.filter(
    (terme) => termeApplicable(fichier, terme) && contenu.toLowerCase().includes(terme),
  );
  const cheminNormalise = fichier.toLowerCase();
  for (const terme of interdits) {
    if (!termeApplicable(fichier, terme)) continue;
    if (cheminNormalise.includes(terme) && !trouves.includes(terme)) {
      trouves.push(terme);
    }
  }
  for (const { nom, regex, exempte } of MOTIFS_REGEX) {
    if (exempte.has(fichier)) continue;
    if (regex.test(contenu)) trouves.push(nom);
  }
  // JSON peut échapper plusieurs fois un chemin ; les URL peuvent l'encoder.
  // On conserve aussi la vue brute pour les anciennes contre-épreuves exactes.
  let normalise = `${fichier}\n${contenu}`.toLowerCase();
  for (let tour = 0; tour < 3; tour++) {
    normalise = normalise.replace(/(?:%[0-9a-f]{2})+/gu, (octets) => {
      try { return decodeURIComponent(octets); } catch { return octets; }
    });
  }
  normalise = normalise.replace(/\\+/gu, '/');
  const identite = ['pat', '(?:ri(?:ce)?)?'].join('');
  const nouveaux = [
    new RegExp(`(?:/(?:home|data|users|media)/|/mnt/[a-z]/users/|[a-z]:/users/)${identite}(?:/|\\b)`, 'u'),
    new RegExp(['cusers', 'patri'].join(''), 'u'),
    new RegExp(['pat', 'rice', 'hu', 'etz\\.fr'].join(''), 'u'),
    new RegExp(['pat', 'rice', '\\.', 'huetz', '@', 'gmail\\.com'].join(''), 'u'),
    new RegExp(['videos', 'partage'].join('/'), 'u'),
    new RegExp(['z:/', 'partage'].join(''), 'u'),
    new RegExp(['cascade', 'projects'].join(''), 'u'),
  ];
  if (trouves.length === 0 && (
    nouveaux.some((regex) => regex.test(normalise)) ||
    interdits.some((terme) => termeApplicable(fichier, terme) && normalise.includes(terme))
  )) trouves.push('donnee-privee-normalisee');
  return trouves;
}

interface DetectionFixture {
  nom: string;
  fichier: string;
  contenu: string;
  motif: string;
  interdits?: readonly string[];
}

const DETECTION_FIXTURES: DetectionFixture[] = [
  {
    nom: 'chemin home auteur',
    fichier: ['fixtures/', 'home-author', '.md'].join(''),
    contenu: ['témoin : ', ['/', 'home', '/', 'pat', 'rice'].join('')].join(''),
    motif: ['/', 'home', '/', 'pat', 'rice'].join(''),
  },
  {
    nom: 'chemin données auteur',
    fichier: 'fixtures/data-author.md',
    contenu: ['témoin : ', CHEMIN_DATA_AUTEUR].join(''),
    motif: CHEMIN_DATA_AUTEUR,
  },
  {
    nom: 'chemin Windows avec slash',
    fichier: ['fixtures/', 'windows-forward', '.md'].join(''),
    contenu: ['témoin : ', ['c:/users/', 'patri'].join('')].join(''),
    motif: ['c:/users/', 'patri'].join(''),
  },
  {
    nom: 'chemin Windows avec antislash',
    fichier: ['fixtures/', 'windows-backslash', '.md'].join(''),
    contenu: ['témoin : ', ['c:', '\\', 'users', '\\', 'patri'].join('')].join(''),
    motif: ['c:', '\\', 'users', '\\', 'patri'].join(''),
  },
  {
    nom: 'dépôt privé de passation',
    fichier: ['fixtures/', 'handoff-repository', '.md'].join(''),
    contenu: ['témoin : ', ['claude', '-et-', 'patrice'].join('')].join(''),
    motif: ['claude', '-et-', 'patrice'].join(''),
  },
  {
    nom: 'ancien moteur d’exploration privé',
    fichier: ['fixtures/', 'old-explorer', '.md'].join(''),
    contenu: ['témoin : ', ['gitnexus', '-rs'].join('')].join(''),
    motif: ['gitnexus', '-rs'].join(''),
  },
  {
    nom: 'outil éditorial hors pont MCP',
    fichier: ['fixtures/', 'editorial-outside-mcp-bridge', '.md'].join(''),
    contenu: ['témoin : ', ['pub', 'commander'].join('')].join(''),
    motif: ['pub', 'commander'].join(''),
  },
  {
    nom: 'nom de la machine de l’auteur',
    fichier: ['fixtures/', 'author-host', '.md'].join(''),
    contenu: ['témoin : ', ['minis', 'tar'].join(''), '-linux'].join(''),
    motif: ['minis', 'tar'].join(''),
  },
  {
    nom: 'adresse privée RFC 1918 /16',
    fichier: ['fixtures/', 'private-ip-16', '.md'].join(''),
    contenu: ['témoin : http://', ['192', '168', '7', '9'].join('.'), ':445/'].join(''),
    motif: 'ip-lan-16',
  },
  {
    nom: 'adresse privée RFC 1918 /8',
    fichier: ['fixtures/', 'private-ip-8', '.md'].join(''),
    contenu: ['témoin : http://', ['10', '3', '7', '9'].join('.'), ':8080/'].join(''),
    motif: 'ip-lan-8',
  },
  {
    nom: 'identifiant privé tireté RFC 1918 /16',
    fichier: ['fixtures/', 'private-ip-dashed-16', '.md'].join(''),
    contenu: ['témoin : ws://', ['192', '168', '7', '9'].join('-'), ':3000/ws'].join(''),
    motif: 'ip-privee-tiretee',
  },
  {
    nom: 'identifiant privé tireté RFC 1918 /8',
    fichier: ['fixtures/', 'private-ip-dashed-8', '.md'].join(''),
    contenu: ['témoin : peer-', ['10', '3', '7', '9'].join('-'), ':3000'].join(''),
    motif: 'ip-privee-tiretee',
  },
  {
    nom: 'identifiant privé tireté RFC 1918 /12',
    fichier: ['fixtures/', 'private-ip-dashed-12', '.md'].join(''),
    contenu: ['témoin : ws://', ['172', '20', '7', '9'].join('-'), ':3000/ws'].join(''),
    motif: 'ip-privee-tiretee',
  },
  {
    nom: 'identifiant privé tireté RFC 6598',
    fichier: ['fixtures/', 'private-ip-dashed-shared', '.md'].join(''),
    contenu: ['témoin : ws://', ['100', '77', '5', '9'].join('-'), ':3000/ws'].join(''),
    motif: 'ip-privee-tiretee',
  },
  {
    nom: 'adresse de réseau maillé RFC 6598',
    fichier: ['fixtures/', 'mesh-ip', '.md'].join(''),
    contenu: ['témoin : ws://', ['100', '77', '5', '9'].join('.'), ':3000/ws'].join(''),
    motif: 'ip-maillee',
  },
  {
    nom: 'identifiant de projet vidéo en dur',
    fichier: ['fixtures/', 'video-project-id', '.md'].join(''),
    contenu: [
      'témoin : https://labs.google/fx/fr/tools/',
      ['flow', 'project'].join('/'),
      '/',
      '1f2e3d4c-5b6a-4798-8765-0a1b2c3d4e5f',
    ].join(''),
    motif: 'uuid-projet-video',
  },
  {
    nom: 'organisme témoin FR',
    fichier: ['fixtures/', 'employment-agency-fr', '.md'].join(''),
    contenu: ['témoin : ', ['france', ' ', 'travail'].join('')].join(''),
    motif: ['france', ' ', 'travail'].join(''),
  },
  {
    nom: 'organisme témoin accentué',
    fichier: ['fixtures/', 'employment-agency-accented', '.md'].join(''),
    contenu: ['témoin : ', ['pôle', ' ', 'emploi'].join('')].join(''),
    motif: ['pôle', ' ', 'emploi'].join(''),
  },
  {
    nom: 'organisme témoin sans accent',
    fichier: ['fixtures/', 'employment-agency-unaccented', '.md'].join(''),
    contenu: ['témoin : ', ['pole', ' ', 'emploi'].join('')].join(''),
    motif: ['pole', ' ', 'emploi'].join(''),
  },
  {
    nom: 'situation témoin accentuée',
    fichier: ['fixtures/', 'unemployment-insurance-accented', '.md'].join(''),
    contenu: ['témoin : ', ['assurance', ' ', 'chômage'].join('')].join(''),
    motif: ['assurance', ' ', 'chômage'].join(''),
  },
  {
    nom: 'situation témoin sans accent',
    fichier: ['fixtures/', 'unemployment-insurance-unaccented', '.md'].join(''),
    contenu: ['témoin : ', ['assurance', ' ', 'chomage'].join('')].join(''),
    motif: ['assurance', ' ', 'chomage'].join(''),
  },
  {
    nom: 'situation témoin composée',
    fichier: ['fixtures/', 'unemployment-benefit-cumul', '.md'].join(''),
    contenu: ['témoin : ', ['cumul', ' ', 'are'].join('')].join(''),
    motif: ['cumul', ' ', 'are'].join(''),
  },
  {
    nom: 'client public témoin',
    fichier: ['fixtures/', 'public-client-name', '.md'].join(''),
    contenu: ['témoin : ', ['prestataire du', ' ', 'client-exemple'].join('')].join(''),
    motif: ['prestataire du', ' ', 'client-exemple'].join(''),
    interdits: [['prestataire du', ' ', 'client-exemple'].join('')],
  },
  {
    nom: 'statut personnel témoin',
    fichier: ['fixtures/', 'jobseeker-status', '.md'].join(''),
    contenu: ['témoin : ', ['demandeur d', '\'', 'emploi'].join('')].join(''),
    motif: ['demandeur d', '\'', 'emploi'].join(''),
  },
  {
    nom: 'préfixe réseau maillé privé',
    fichier: ['fixtures/', 'mesh-prefix-author', '.md'].join(''),
    contenu: ['témoin : ws://', ['100', '73', '5', '9'].join('.'), ':3000/ws'].join(''),
    motif: ['100', '73', ''].join('.'),
  },
  {
    nom: 'adresse maillée complète de la machine GPU',
    fichier: ['fixtures/', 'mesh-prefix-author', '.md'].join(''),
    contenu: ['témoin : http://', ['100', '73', '222', '64'].join('.'), ':11434'].join(''),
    motif: ['100', '73', ''].join('.'),
  },
  {
    nom: 'persona privée',
    fichier: ['fixtures/', 'private-persona', '.md'].join(''),
    contenu: ['témoin : chaîne de ', ['Ja', 'de'].join(''), ' Rivière'].join(''),
    motif: 'persona-privee',
  },
  {
    nom: 'nom de la machine GPU de l’auteur',
    fichier: ['fixtures/', 'author-gpu-host', '.md'].join(''),
    contenu: ['témoin : ', ['dark', 'star'].join(''), '-linux'].join(''),
    motif: ['dark', 'star'].join(''),
  },
  {
    nom: 'espace de brouillons privé',
    fichier: ['fixtures/', 'private-drafts-workspace', '.md'].join(''),
    contenu: ['témoin : ~/DEV/', ['projet-exemple', '-drafts'].join(''), '/vague/NOTE.md'].join(''),
    motif: ['projet-exemple', '-drafts'].join(''),
    interdits: [['projet-exemple', '-drafts'].join('')],
  },
  {
    nom: 'dépôt de formation privé',
    fichier: ['fixtures/', 'private-training-repo', '.md'].join(''),
    contenu: ['témoin : ~/DEV/', ['formation', '-exemple-', 'demo'].join('')].join(''),
    motif: ['formation', '-exemple-', 'demo'].join(''),
    interdits: [['formation', '-exemple-', 'demo'].join('')],
  },
  {
    nom: 'chemin home diminutif auteur',
    fichier: ['fixtures/', 'home-short-author', '.md'].join(''),
    contenu: ['témoin : ', ['/', 'home', '/', 'pat', '/.config'].join('')].join(''),
    motif: 'donnee-privee-normalisee',
  },
  {
    nom: 'chemin Windows diminutif auteur',
    fichier: ['fixtures/', 'win-short-author', '.md'].join(''),
    contenu: ['témoin : ', ['C:', '\\', 'Users', '\\', 'Pat', '\\book'].join('')].join(''),
    motif: 'donnee-privee-normalisee',
  },
  {
    nom: 'domaine personnel auteur',
    fichier: ['fixtures/', 'personal-domain', '.md'].join(''),
    contenu: ['témoin : https://', ['pat', 'rice', 'hu', 'etz.fr'].join('')].join(''),
    motif: 'donnee-privee-normalisee',
  },
  {
    nom: 'ancien nom du dépôt de passation',
    fichier: ['fixtures/', 'handoff-repository-old-name', '.md'].join(''),
    contenu: ['témoin : ~/DEV/', ['example', '-handoff-', 'repo'].join(''), '/passations/'].join(''),
    motif: ['example', '-handoff-', 'repo'].join(''),
    interdits: [['example', '-handoff-', 'repo'].join('')],
  },
];

/**
 * Contre-épreuves : ce qui NE doit PAS rougir. Sans elles, un motif trop large
 * (la boucle locale, une adresse de documentation, un numéro de version) ferait
 * du garde-fou une alarme qu'on finirait par désarmer.
 */
const NON_DETECTIONS = [
  { nom: 'mot contenant la persona sans être elle', contenu: ['ja', 'deite et ', 'ja', 'des'].join('') },
  { nom: 'boucle locale', contenu: ['http://', ['127', '0', '0', '1'].join('.'), ':3000'].join('') },
  { nom: 'boucle locale tiretée', contenu: ['peer-', ['127', '0', '0', '1'].join('-'), ':3000'].join('') },
  { nom: 'adresse de documentation RFC 5737 (TEST-NET-3)', contenu: ['ws://', ['203', '0', '113', '10'].join('.'), ':3000/ws'].join('') },
  { nom: 'adresse de documentation RFC 5737 tiretée', contenu: ['ws://', ['203', '0', '113', '10'].join('-'), ':3000/ws'].join('') },
  { nom: 'adresse de documentation RFC 5737 (TEST-NET-2)', contenu: ['http://', ['198', '51', '100', '20'].join('.'), ':8080'].join('') },
  { nom: 'adresse de documentation RFC 5737 tiretée', contenu: ['http://', ['198', '51', '100', '20'].join('-'), ':8080'].join('') },
  { nom: 'numéro de version à trois segments', contenu: ['"autoprefixer": "^', ['10', '5', '4'].join('.'), '"'].join('') },
  { nom: 'numéro de version tireté à trois segments', contenu: ['version-', ['10', '5', '4'].join('-')].join('') },
  { nom: 'plage maillée hors 64-127', contenu: ['http://', ['100', '12', '0', '1'].join('.')].join('') },
  { nom: 'plage maillée tiretée hors 64-127', contenu: ['peer-', ['100', '12', '0', '1'].join('-')].join('') },
  { nom: 'UUID hors contexte de projet vidéo', contenu: 'id: f65b8e2d-83ca-4b26-8bc2-b21ece813c4b' },
] as const;

/**
 * Aucun fichier suivi n'est exempté : l'ancienne liste de rapports historiques
 * (chemins absolus de l'auteur) laissait passer ces chemins dans l'arbre publié.
 * Même règle que scripts/scan-personal-data.py (HISTORICAL_PATH_REPORTS vide).
 */
function fichiersSuivis(): string[] {
  return trackedTextFiles(RACINE);
}

describe('aucune donnée personnelle dans un dépôt public', () => {
  it.each(DETECTION_FIXTURES)('détecte isolément le motif : $nom', ({ fichier, contenu, motif, interdits }) => {
    expect(detecterMotifsInterdits(fichier, contenu, interdits)).toEqual([motif]);
  });

  it.each(DETECTION_FIXTURES.filter(fixture => fixture.interdits))('contre-épreuve du motif fictif : $nom', ({ fichier, contenu, motif, interdits }) => {
    expect(detecterMotifsInterdits(fichier, contenu.replace(motif, 'projet-public'), interdits)).toEqual([]);
  });

  it.each(NON_DETECTIONS)('ne rougit pas sur : $nom', ({ contenu }) => {
    expect(detecterMotifsInterdits(['fixtures/', 'neutral', '.md'].join(''), contenu)).toEqual([]);
  });

  it('aucun fichier suivi ne nomme la situation ou l’infrastructure privée de l’auteur', () => {
    const fautifs: string[] = [];

    for (const fichier of fichiersSuivis()) {
      const vue = readTrackedFileView(join(RACINE, fichier));
      const contenu = vue.text.toLowerCase();
      const trouves = detecterMotifsInterdits(fichier, contenu);
      if (vue.gps) trouves.push(['coordonnees', '-gps'].join(''));
      if (trouves.length > 0) {
        fautifs.push(`${fichier} → ${trouves.join(', ')}`);
      }
    }

    expect(
      fautifs,
      'Ce dépôt est public. Ces termes désignent la situation ou l’infrastructure privée de son auteur et ' +
        'ne doivent pas y figurer — pas même comme sujet d’essai dans un test.\n' +
        'Pour un test : utiliser « organisme témoin » et poser INFLUENCER_EXCLUDED_TOPICS ' +
        'dans le test lui-même.\n' +
        'Pour un document de travail : le dépôt privé de passation, hors de ce dépôt public.\n\n' +
        fautifs.join('\n'),
    ).toEqual([]);
  // Les binaires et médias suivis sont aussi balayés ; plafond borné pour l'arbre entier.
  }, 60_000);
});

describe('contre-revue : variantes de données privées', () => {
  it.each(privacyReviewVariants)('variante revue $id', ({ fichier, contenu }) => {
    expect(detecterMotifsInterdits(fichier, contenu).length).toBeGreaterThan(0);
  });
});
