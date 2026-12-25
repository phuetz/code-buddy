/**
 * `/resume` dans la session interactive.
 *
 * - `listResumableSessions` : sessions récentes du projet (date, titre ou
 *   premier message, nombre de tours), logique pure.
 * - `resumeSessionIntoAgent` : sauvegarde la conversation courante, puis
 *   hydrate l'agent avec la session choisie par `hydratePersistedSession`
 *   (même chemin que `buddy --resume` : `restoreSessionHistory` répare les
 *   paires appel/résultat par `repairToolCallPairs`).
 * - `handleResumeText` : repli textuel hors interface Ink (headless, tests).
 */
import path from 'node:path';
import type { ChatEntry } from '../../agent/types.js';
import type { Session, SessionStore } from '../../persistence/session-store.js';
import { loadSessionCommandsConfig, type SessionCommandsConfig } from '../../config/session-commands.js';
import type { CommandHandlerResult } from './branch-handlers.js';

export interface ResumableSessionRow {
  id: string;
  /** Id court affiché, accepté tel quel par `/resume <id>`. */
  shortId: string;
  title: string;
  lastAccessedAt: Date;
  /** Tours utilisateur (messages `user`). */
  turns: number;
  messageCount: number;
  workingDirectory: string;
}

type ResumeConfig = SessionCommandsConfig['resume'];

/**
 * Id court lisible : sans le préfixe commun (`session_…` pour tous les ids du
 * magasin, donc identique d'une ligne à l'autre), limité à `shortIdChars`.
 * La recherche de `/resume <id>` accepte une sous-chaîne, donc cet id suffit.
 */
export function shortSessionId(id: string, config: ResumeConfig = loadSessionCommandsConfig().resume): string {
  const prefix = config.idPrefixes.find((p) => id.startsWith(p) && id.length > p.length);
  return (prefix ? id.slice(prefix.length) : id).slice(0, config.shortIdChars);
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : text;
}

/** Titre affiché : le nom de la session, ou son premier message si le nom est celui par défaut. */
export function sessionTitle(session: Pick<Session, 'name' | 'messages'>, config: ResumeConfig): string {
  const name = flat(session.name ?? '');
  const defaultName = !name || new RegExp(config.defaultNamePattern).test(name);
  const firstUser = session.messages.find((m) => m.type === 'user' && m.content.trim());
  const title = defaultName && firstUser ? flat(firstUser.content) : name || '(sans titre)';
  return truncate(title, config.titleMaxChars);
}

function sameDirectory(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

export interface ListResumableOptions {
  cwd: string;
  /** Session courante : inutile de la proposer. */
  excludeId?: string | null;
  config?: ResumeConfig;
}

/** Sessions récentes reprenables, les plus récentes d'abord. */
export function listResumableSessions(
  sessions: readonly Session[],
  options: ListResumableOptions,
): ResumableSessionRow[] {
  const config = options.config ?? loadSessionCommandsConfig().resume;
  return [...sessions]
    .sort((a, b) => b.lastAccessedAt.getTime() - a.lastAccessedAt.getTime())
    .slice(0, config.scanLimit)
    .filter((s) => s.id !== options.excludeId)
    .filter((s) => s.messages.some((m) => m.type === 'user'))
    .filter((s) => !config.projectOnly || !s.workingDirectory || sameDirectory(s.workingDirectory, options.cwd))
    .slice(0, config.pickerLimit)
    .map((s) => ({
      id: s.id,
      shortId: shortSessionId(s.id, config),
      title: sessionTitle(s, config),
      lastAccessedAt: s.lastAccessedAt,
      turns: s.messages.filter((m) => m.type === 'user').length,
      messageCount: s.messages.length,
      workingDirectory: s.workingDirectory,
    }));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Date stable (indépendante de la locale) : AAAA-MM-JJ HH:MM. */
export function formatResumeDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatTurns(turns: number): string {
  return `${turns} tour${turns > 1 ? 's' : ''}`;
}

/**
 * Une ligne du sélecteur ajustée à `width` colonnes : date, titre, tours, id court.
 * Le titre se tronque en premier ; l'id court disparaît sous 60 colonnes.
 */
export function formatResumeRow(row: ResumableSessionRow, width: number): string {
  const date = formatResumeDate(row.lastAccessedAt);
  const turns = formatTurns(row.turns).padStart(9);
  const id = width >= 60 ? `  ${row.shortId}` : '';
  const fixed = date.length + 2 + 2 + turns.length + id.length;
  const room = Math.max(8, width - fixed - 4);
  // Titre complété jusqu'à `room` : tours et id restent alignés d'une ligne à l'autre.
  const shown = truncate(row.title, room);
  const title = shown + ' '.repeat(Math.max(0, room - [...shown].length));
  return `${date}  ${title}  ${turns}${id}`;
}

/** Agent minimal nécessaire à la reprise (facilite les tests). */
export interface ResumeAgent {
  getSessionStore(): SessionStore;
  hydratePersistedSession(session: Session): void;
  getChatHistory(): ChatEntry[];
  persistInteractiveSession?(): Promise<void>;
}

export type ResumeOutcome =
  | { kind: 'resumed'; session: Session; entries: ChatEntry[] }
  | { kind: 'current'; session: Session }
  | { kind: 'ambiguous'; matches: Session[] }
  | { kind: 'none' };

/** Reprend `rawId` (id complet ou préfixe sans ambiguïté) dans l'agent. */
export async function resumeSessionIntoAgent(agent: ResumeAgent, rawId: string): Promise<ResumeOutcome> {
  const store = agent.getSessionStore();
  const { resolveSessionIdMatch } = await import('../../cli/session-commands.js');
  const match = resolveSessionIdMatch(store.listSessions(), rawId.trim());
  if (match.kind === 'ambiguous') return { kind: 'ambiguous', matches: match.matches };
  if (match.kind === 'none') return { kind: 'none' };
  if (match.session.id === store.getCurrentSessionId()) return { kind: 'current', session: match.session };
  // La conversation en cours est enregistrée avant d'être remplacée.
  await agent.persistInteractiveSession?.();
  const session = await store.resumeSession(match.session.id);
  if (!session) return { kind: 'none' };
  agent.hydratePersistedSession(session);
  return { kind: 'resumed', session, entries: agent.getChatHistory() };
}

function assistant(content: string): ChatEntry {
  return { type: 'assistant', content, timestamp: new Date() };
}

/** Texte du résultat d'une reprise, partagé par le sélecteur et `/resume <id>`. */
export function describeResumeOutcome(outcome: ResumeOutcome, rawId: string, config = loadSessionCommandsConfig().resume): string {
  switch (outcome.kind) {
    case 'resumed': {
      const turns = outcome.session.messages.filter((m) => m.type === 'user').length;
      return `📂 Session reprise : ${outcome.session.name} (${shortSessionId(outcome.session.id, config)}) — ${formatTurns(turns)}, ${outcome.session.messages.length} messages.`;
    }
    case 'current':
      return `Cette session est déjà la session en cours (${shortSessionId(outcome.session.id, config)}).`;
    case 'ambiguous':
      return [
        `Identifiant ambigu : « ${rawId} » désigne ${outcome.matches.length} sessions. Donnez plus de caractères :`,
        ...outcome.matches.slice(0, config.pickerLimit).map((s) => `  ${s.id}  ${s.name}`),
      ].join('\n');
    case 'none':
      return `Session introuvable : « ${rawId} ». Tapez /resume pour choisir dans la liste.`;
  }
}

/**
 * Applique une reprise à l'historique affiché : la vue reçoit l'historique
 * hydraté, suivi d'une ligne qui confirme la reprise.
 */
export async function resumeIntoChat(
  agent: ResumeAgent,
  rawId: string,
  setChatHistory: (update: (prev: ChatEntry[]) => ChatEntry[]) => void,
): Promise<ResumeOutcome> {
  let outcome: ResumeOutcome;
  try {
    outcome = await resumeSessionIntoAgent(agent, rawId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setChatHistory((prev) => [...prev, assistant(`❌ Reprise impossible : ${message}`)]);
    return { kind: 'none' };
  }
  const notice = assistant(describeResumeOutcome(outcome, rawId));
  if (outcome.kind === 'resumed') {
    const entries = outcome.entries;
    setChatHistory(() => [...entries, notice]);
  } else {
    setChatHistory((prev) => [...prev, notice]);
  }
  return outcome;
}

/** Liste textuelle (hors interface Ink, ou quand aucun sélecteur n'est monté). */
export function formatResumeList(rows: readonly ResumableSessionRow[], width = 100): string {
  if (rows.length === 0) return 'Aucune session à reprendre pour ce projet.';
  return [
    `Sessions récentes de ce projet (${rows.length}) :`,
    ...rows.map((row) => `  ${formatResumeRow(row, width)}`),
    '',
    'Reprendre : /resume <id> (l’id court affiché suffit).',
  ].join('\n');
}

/** `__RESUME_SESSION__` hors interface Ink : liste, sans reprise (aucun agent à hydrater). */
export async function handleResumeText(
  args: string[],
  store: Pick<SessionStore, 'listSessions' | 'getCurrentSessionId'>,
  cwd: string = process.cwd(),
): Promise<CommandHandlerResult> {
  const rows = listResumableSessions(store.listSessions(), { cwd, excludeId: store.getCurrentSessionId() });
  const id = args.join(' ').trim();
  const content = id
    ? `La reprise d'une session se fait dans l'interface interactive : \`buddy --resume ${id}\`.\n\n${formatResumeList(rows)}`
    : formatResumeList(rows);
  return { handled: true, entry: assistant(content) };
}
