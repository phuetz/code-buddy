/**
 * Tours d'itération d'App Studio (après la première génération) — modèle pur.
 *
 * Trois écarts avec bolt.new se règlent ici, sans React ni IPC :
 * - **édition ciblée** : le message de l'utilisateur est enveloppé d'une
 *   consigne « modifie par `str_replace`, ne réécris pas les fichiers entiers,
 *   ne touche qu'aux fichiers nécessaires » (bolt.new annonce ~20 % de jetons
 *   en moins avec ses « diff based edits ») ;
 * - **fichiers verrouillés** : leur liste est rappelée au modèle, et
 *   `lockedPathsTouched` dit lesquels un tour a quand même modifiés (Cowork les
 *   remet ensuite dans leur état d'avant le tour : le verrou est appliqué,
 *   pas seulement demandé) ;
 * - **mode discussion** : on planifie sans rien écrire ; tout fichier modifié
 *   pendant un tour de discussion est lui aussi remis en l'état.
 *
 * @module renderer/components/studio/iteration-prompt
 */

import type { BuildNote } from './build-notes.js';
import { actionHeader, REQUEST_SENTINEL, type ChatAction } from './chat-actions.js';
import { bodyLang, replyLanguageLine, type PromptLang } from './prompt-lang.js';

export type IterationMode = 'build' | 'discuss';

export interface IterationOptions {
  lockedFiles?: readonly string[];
  mode?: IterationMode;
  /** Contexte joint (élément ciblé, journaux, fichiers, noms des secrets) — voir request-context. */
  context?: string;
  /** Langue de l'interface : les consignes la suivent (défaut : anglais, langue par défaut de l'application). */
  lang?: PromptLang;
  /**
   * La « demande » est fabriquée par App Studio (« Implémenter le plan », correction depuis la console) :
   * l'en-tête porte l'identité de l'action, et la bulle affiche son libellé traduit, pas ce texte.
   */
  action?: ChatAction;
  /** Consigne du mode du compositeur (discuter / planifier), déjà dans la langue des consignes. */
  instruction?: string;
}

const COPY = {
  fr: {
    locked:
      'Fichiers VERROUILLÉS — ne les modifie pas, ne les supprime pas, ne les renomme pas ' +
      '(toute modification sera annulée automatiquement) :',
    discuss: (replyIn: string) => [
      "Ne modifie AUCUN fichier et n'exécute aucune commande dans ce tour : réfléchis avec moi.",
      `Lis les fichiers utiles si besoin, puis réponds ${replyIn} : ce que tu comprends de la demande, ` +
        'les options avec leurs compromis, et un plan numéroté des fichiers à créer ou modifier.',
      "Termine en proposant de l'implémenter.",
    ],
    replyIn: 'en français',
    build: [
      "L'application existe déjà. Applique la demande ci-dessous par des modifications CIBLÉES :",
      '- relis le fichier concerné puis modifie-le avec `str_replace` (ou `multi_edit`) sur le seul passage à changer ;',
      '- ne réécris pas un fichier entier qui existe déjà, ne régénère pas les fichiers non concernés ;',
      '- `create_file` seulement pour un fichier NOUVEAU ; déclare toute nouvelle dépendance dans package.json ;',
      "- n'exécute aucune commande (App Studio installe, relance et vérifie l'aperçu lui-même).",
    ],
  },
  en: {
    locked: 'LOCKED files — do not modify, delete or rename them (any change will be reverted automatically):',
    discuss: (replyIn: string) => [
      'Do NOT modify any file and do not run any command in this turn: think it through with me.',
      `Read the relevant files if needed, then reply ${replyIn}: what you understand of the request, ` +
        'the options with their trade-offs, and a numbered plan of the files to create or modify.',
      'End by offering to implement it.',
    ],
    replyIn: 'in English',
    build: [
      'The app already exists. Apply the request below with TARGETED edits:',
      '- read the relevant file, then edit it with `str_replace` (or `multi_edit`) on the one passage to change;',
      '- do not rewrite an existing file entirely, do not regenerate unrelated files;',
      '- use `create_file` only for a NEW file; declare any new dependency in package.json;',
      '- do not run any command (App Studio installs, restarts and checks the preview itself).',
    ],
  },
} as const;

function lockedBlock(locked: readonly string[], lang: PromptLang): string {
  if (locked.length === 0) return '';
  return ['', COPY[bodyLang(lang)].locked, ...locked.map((p) => `- ${p}`)].join('\n');
}

/**
 * Enveloppe d'un tour d'itération : en-tête neutre (`[App Studio · build|discuss|<action>]`), consignes
 * dans la langue de l'interface, contexte joint, puis la demande après `[App Studio · request]`.
 */
export function buildIterationPrompt(text: string, options: IterationOptions = {}): string {
  const request = text.trim();
  const locked = [...(options.lockedFiles ?? [])];
  const lang = options.lang ?? 'en';
  const copy = COPY[bodyLang(lang)];
  const mode = options.mode === 'discuss' ? 'discuss' : 'build';
  const replyIn = lang === 'zh' ? 'in Simplified Chinese (简体中文)' : copy.replyIn;
  return [
    actionHeader(options.action ?? { key: mode }),
    replyLanguageLine(lang) ?? '',
    ...(mode === 'discuss' ? copy.discuss(replyIn) : copy.build),
    options.instruction ?? '',
    lockedBlock(locked, lang),
    options.context ? `\n${options.context}` : '',
    '',
    REQUEST_SENTINEL,
    request,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function normalize(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** Un chemin est couvert par un verrou exact, ou par un dossier verrouillé qui le contient. */
export function isPathLocked(filePath: string, locked: readonly string[]): boolean {
  const target = normalize(filePath);
  return locked.some((raw) => {
    const lock = normalize(raw);
    return lock !== '' && (target === lock || target.startsWith(`${lock}/`));
  });
}

/** Chemins modifiés par un tour qui tombent sous un verrou. */
export function lockedPathsTouched(changed: readonly string[], locked: readonly string[]): string[] {
  if (locked.length === 0) return [];
  return [...new Set(changed.map(normalize))].filter((p) => isPathLocked(p, locked)).sort();
}

/** Bascule un chemin dans la liste des verrous (ajout ou retrait), triée et sans doublon. */
export function toggleLock(locked: readonly string[], filePath: string): string[] {
  const target = normalize(filePath);
  const set = new Set(locked.map(normalize));
  if (set.has(target)) set.delete(target);
  else set.add(target);
  return [...set].filter(Boolean).sort();
}

/**
 * Cas de la bande de build après une annulation de modifications interdites : le CAS et ses paramètres,
 * jamais une phrase (elle est écrite au rendu par `describeBuildNote`, dans la langue active).
 */
export function revertNote(reverted: readonly string[], mode: IterationMode): BuildNote | null {
  if (reverted.length === 0) return null;
  const files = reverted.slice(0, 3).join(', ') + (reverted.length > 3 ? '…' : '');
  return mode === 'discuss' ? { kind: 'discussionReverted', total: reverted.length, files } : { kind: 'lockedReverted', files };
}
