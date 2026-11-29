/**
 * Contexte joint à une demande d'App Studio — modèle pur (sans React ni IPC).
 *
 * Quatre écarts avec bolt.new se règlent ici :
 * - **élément sélectionné dans l'aperçu** : la demande porte sur LUI, avec son
 *   fichier, ses lignes et leur code actuel (le modèle n'a pas à chercher) ;
 * - **journaux** (console du navigateur, serveur de dev) joints à une demande ;
 * - **fichiers inclus / exclus** du contexte, avec une estimation en jetons ;
 * - **secrets** : seuls leurs NOMS sont donnés au modèle, jamais une valeur.
 *
 * @module renderer/components/studio/request-context
 */

import { bodyLang, type PromptLang } from './prompt-lang.js';

export interface ElementDescriptor {
  tag: string;
  id?: string;
  classes?: string[];
  text?: string;
  selector?: string;
  component?: string;
  source?: { fileName: string; lineNumber?: number; columnNumber?: number };
}

export interface ElementLocation {
  file: string;
  startLine: number;
  endLine: number;
  excerpt: string;
  method: 'source' | 'composant' | 'texte' | 'classe' | 'id';
  dataOrigin?: { file: string; line: number };
}

export interface TargetElement {
  element: ElementDescriptor;
  location: ElementLocation | null;
}

export type LogSource = 'navigateur' | 'serveur';

export interface AttachedLogs {
  source: LogSource;
  lines: string[];
}

export interface PinnedFile {
  path: string;
  content: string;
}

export interface RequestContext {
  target?: TargetElement | null;
  logs?: AttachedLogs[];
  files?: PinnedFile[];
  excluded?: string[];
  secretNames?: string[];
  image?: boolean;
}

const METHOD_LABEL: Record<'fr' | 'en', Record<ElementLocation['method'], string>> = {
  fr: {
    source: 'source React exacte',
    composant: 'nom du composant',
    texte: 'texte visible',
    classe: 'classes CSS',
    id: 'identifiant',
  },
  en: {
    source: 'exact React source',
    composant: 'component name',
    texte: 'visible text',
    classe: 'CSS classes',
    id: 'identifier',
  },
};

const MAX_LOG_LINES = 40;
const MAX_LOG_LINE = 300;

/** ≈ 4 caractères par jeton (même règle que le processus principal). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Coût forfaitaire compté pour une image jointe (ordre de grandeur d'une vignette). */
export const IMAGE_TOKEN_ESTIMATE = 1000;

function fenceLang(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase() ?? '';
  return ['tsx', 'ts', 'jsx', 'js', 'vue', 'html', 'css', 'svelte'].includes(ext) ? ext : '';
}

/** Libellé court de l'élément : `<button.primary> « Ajouter »` (guillemets de la langue de l'interface). */
export function elementLabel(element: ElementDescriptor, lang: PromptLang = 'en'): string {
  const cls = (element.classes ?? []).slice(0, 2).map((c) => `.${c}`).join('');
  const id = element.id ? `#${element.id}` : '';
  const quoted = element.text ? `${element.text.slice(0, 40)}${element.text.length > 40 ? '…' : ''}` : '';
  const text = quoted ? (lang === 'fr' ? ` « ${quoted} »` : ` “${quoted}”`) : '';
  return `<${element.tag}${id}${cls}>${text}`;
}

const COPY = {
  fr: {
    target: "Élément ciblé dans l'aperçu (cliqué par l'utilisateur) — la demande porte sur CET élément :",
    element: 'élément',
    component: 'composant',
    selector: 'sélecteur',
    source: (file: string, start: number, end: number, method: string) =>
      `- source : ${file}, lignes ${start} à ${end} (localisé par : ${method})`,
    currentCode: 'Code actuel de ces lignes :',
    reused: (text: string, originFile: string, originLine: number, file: string) =>
      `Attention : ces lignes sont un composant RÉUTILISÉ ; le texte « ${text} » de l'élément cliqué vient des données ` +
      `(${originFile}, ligne ${originLine}). La demande ne vise que CET élément, pas toutes les instances : ` +
      `ajoute à ${file} une prop optionnelle (ou une condition) qui applique le changement, ` +
      `puis active-la seulement pour cette donnée dans ${originFile}. Les deux modifications sont nécessaires pour que le rendu change ; ` +
      'une classe CSS sans règle ne change rien (ajoute la règle, ou un style en ligne), et toute prop utilisée doit être déstructurée.',
    editHere: (file: string) =>
      `Modifie ce passage de ${file} (str_replace sur ces lignes) ; ne touche pas au reste de l'app sauf si la demande l'exige. ` +
      'Inutile de parcourir les autres fichiers.',
    notLocated: "- source : non localisée — retrouve l'élément par son texte et ses classes, puis modifie-le lui seul.",
    logsBrowser: 'console du navigateur (aperçu)',
    logsServer: 'serveur de dev',
    logs: (title: string, count: number) => `Journaux joints — ${title} (${count} ligne(s)) :`,
    files: 'Fichiers joints au contexte (contenu actuel, inutile de les relire) :',
    fileTag: 'fichier',
    pathAttr: 'chemin',
    excluded: (list: string) => `Hors contexte — ne lis pas et ne modifie pas : ${list}`,
    secrets: (list: string) =>
      `Variables d'environnement du projet (valeurs SECRÈTES fournies au serveur de dev, jamais visibles) : ${list}. ` +
      "Lis-les par import.meta.env.NOM (préfixe VITE_ côté navigateur) ; n'écris jamais de valeur dans le code et ne crée pas de fichier .env.",
    image: 'Une image de référence (maquette ou capture) est jointe : reproduis-en la mise en page, les couleurs et la hiérarchie.',
  },
  en: {
    target: 'Element targeted in the preview (clicked by the user) — the request is about THIS element:',
    element: 'element',
    component: 'component',
    selector: 'selector',
    source: (file: string, start: number, end: number, method: string) =>
      `- source: ${file}, lines ${start} to ${end} (located by: ${method})`,
    currentCode: 'Current code of these lines:',
    reused: (text: string, originFile: string, originLine: number, file: string) =>
      `Warning: these lines are a REUSED component; the text “${text}” of the clicked element comes from the data ` +
      `(${originFile}, line ${originLine}). The request targets THIS element only, not every instance: ` +
      `add an optional prop (or a condition) to ${file} that applies the change, ` +
      `then enable it only for this data item in ${originFile}. Both edits are needed for the rendering to change; ` +
      'a CSS class without a rule changes nothing (add the rule, or an inline style), and every prop used must be destructured.',
    editHere: (file: string) =>
      `Edit this passage of ${file} (str_replace on these lines); leave the rest of the app alone unless the request requires it. ` +
      'No need to browse the other files.',
    notLocated: '- source: not located — find the element by its text and classes, then edit that element only.',
    logsBrowser: 'browser console (preview)',
    logsServer: 'dev server',
    logs: (title: string, count: number) => `Attached logs — ${title} (${count} line(s)):`,
    files: 'Files attached to the context (current content, no need to read them again):',
    fileTag: 'file',
    pathAttr: 'path',
    excluded: (list: string) => `Out of context — do not read or modify: ${list}`,
    secrets: (list: string) =>
      `Project environment variables (SECRET values provided to the dev server, never visible): ${list}. ` +
      'Read them through import.meta.env.NAME (VITE_ prefix in the browser); never write a value in the code and do not create a .env file.',
    image: 'A reference image (mockup or screenshot) is attached: reproduce its layout, colors and hierarchy.',
  },
} as const;

export function targetBlock(target: TargetElement, lang: PromptLang = 'en'): string {
  const copy = COPY[bodyLang(lang)];
  const { element, location } = target;
  const sep = bodyLang(lang) === 'fr' ? ' : ' : ': ';
  const lines = [copy.target, `- ${copy.element}${sep}${elementLabel(element, lang)}`];
  if (element.component) lines.push(`- ${copy.component}${sep}${element.component}`);
  if (element.selector) lines.push(`- ${copy.selector}${sep}${element.selector}`);
  if (location) {
    lines.push(
      copy.source(location.file, location.startLine, location.endLine, METHOD_LABEL[bodyLang(lang)][location.method]),
      copy.currentCode,
      '```' + fenceLang(location.file),
      location.excerpt,
      '```',
    );
    if (location.dataOrigin && element.text) {
      const origin = location.dataOrigin;
      lines.push(copy.reused(element.text.slice(0, 60), origin.file, origin.line, location.file));
    } else {
      lines.push(copy.editHere(location.file));
    }
  } else {
    lines.push(copy.notLocated);
  }
  return lines.join('\n');
}

export function logsBlock(logs: AttachedLogs, lang: PromptLang = 'en'): string {
  const copy = COPY[bodyLang(lang)];
  const title = logs.source === 'navigateur' ? copy.logsBrowser : copy.logsServer;
  const lines = logs.lines.slice(-MAX_LOG_LINES).map((l) => (l.length > MAX_LOG_LINE ? `${l.slice(0, MAX_LOG_LINE)}…` : l));
  return [copy.logs(title, lines.length), '```', ...lines, '```'].join('\n');
}

export function filesBlock(files: readonly PinnedFile[], lang: PromptLang = 'en'): string {
  if (files.length === 0) return '';
  const copy = COPY[bodyLang(lang)];
  return [
    copy.files,
    ...files.map((f) => `<${copy.fileTag} ${copy.pathAttr}="${f.path}">\n${f.content}\n</${copy.fileTag}>`),
  ].join('\n');
}

/** Bloc de contexte inséré avant la demande (vide s'il n'y a rien à joindre), dans la langue de l'interface. */
export function buildContextBlock(ctx: RequestContext, lang: PromptLang = 'en'): string {
  const copy = COPY[bodyLang(lang)];
  const parts: string[] = [];
  if (ctx.target) parts.push(targetBlock(ctx.target, lang));
  for (const logs of ctx.logs ?? []) if (logs.lines.length > 0) parts.push(logsBlock(logs, lang));
  if (ctx.files && ctx.files.length > 0) parts.push(filesBlock(ctx.files, lang));
  if (ctx.excluded && ctx.excluded.length > 0) parts.push(copy.excluded(ctx.excluded.join(', ')));
  if (ctx.secretNames && ctx.secretNames.length > 0) parts.push(copy.secrets(ctx.secretNames.join(', ')));
  if (ctx.image) parts.push(copy.image);
  return parts.join('\n\n');
}

export function hasContext(ctx: RequestContext): boolean {
  return buildContextBlock({ ...ctx, secretNames: [] }).length > 0;
}

/** Estimation des jetons d'entrée ajoutés par la demande (hors historique de la session). */
export function estimateRequestTokens(prompt: string, ctx: RequestContext): number {
  return estimateTokens(prompt) + (ctx.image ? IMAGE_TOKEN_ESTIMATE : 0);
}

/** Bascule d'un fichier dans la sélection de contexte : neutre → inclus → exclu → neutre. */
export type ContextState = 'inclus' | 'exclu';

export function cycleContextState(current: ContextState | undefined): ContextState | undefined {
  if (current === undefined) return 'inclus';
  if (current === 'inclus') return 'exclu';
  return undefined;
}

/** Garde les lignes utiles d'une console : erreurs et avertissements d'abord si `onlyProblems`. */
export function pickLogLines(
  entries: readonly { level: string; message: string; source?: string; line?: number }[],
  onlyProblems: boolean,
): string[] {
  return entries
    .filter((e) => !onlyProblems || e.level === 'error' || e.level === 'warning')
    .map((e) => `[${e.level}] ${e.message}${e.source ? ` (${e.source}${e.line ? `:${e.line}` : ''})` : ''}`);
}
