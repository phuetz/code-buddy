import { guardedModelFetch } from '../providers/model-egress.js';
/**
 * `/doctor` dans la session interactive : rapport court, une ligne par
 * point, chacune OK / Attention / Erreur avec la correction proposée.
 *
 * La collecte (`collectSessionDoctorInputs`) ne lance aucun processus et ne
 * contacte que l'Ollama configuré, avec le délai de
 * `session-commands.json`. La mise en forme (`buildSessionDoctorLines`,
 * `formatSessionDoctorReport`) est pure. Les valeurs des clés ne sont jamais
 * lues au-delà de leur présence.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir, arch, release } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DoctorCheck } from './index.js';
import { loadSessionCommandsConfig, sessionCommandsOverlayPath, type SessionCommandsConfig } from '../config/session-commands.js';
import { getOllamaBaseUrl } from '../utils/ollama-url.js';

export type SessionDoctorStatus = 'ok' | 'warn' | 'error';

export interface SessionDoctorLine {
  label: string;
  status: SessionDoctorStatus;
  detail: string;
  fix?: string;
}

export interface SessionDoctorInputs {
  env: NodeJS.ProcessEnv;
  version: string;
  node: DoctorCheck;
  platform: string;
  currentModel?: string;
  currentProvider?: string;
  chatGptSignedIn: boolean;
  ollama: { baseUrl: string; reachable: boolean; models: string[]; error?: string };
  paths: {
    userSettings: string;
    userSettingsExists: boolean;
    project: string;
    projectExists: boolean;
    overlay: string;
    overlayExists: boolean;
  };
  profilePermissions: DoctorCheck;
  permissionMode?: string;
  mcp: { configured: number; connected: string[]; tools: number; warnings: string[] };
  /** La session parle à l'Ollama sondé (`ollama.baseUrl`) ; à défaut, déduit du fournisseur. */
  sessionUsesOllama?: boolean;
}

type DoctorConfig = SessionCommandsConfig['doctor'];

const STATUS_LABEL: Record<SessionDoctorStatus, string> = {
  ok: 'OK',
  warn: 'Attention',
  error: 'Erreur',
};

function sameModel(installed: string, wanted: string): boolean {
  const norm = (m: string) => m.trim().toLowerCase().replace(/:latest$/, '');
  return norm(installed) === norm(wanted);
}

/** Lignes du rapport, dans l'ordre d'affichage. */
export function buildSessionDoctorLines(inputs: SessionDoctorInputs, config: DoctorConfig): SessionDoctorLine[] {
  const lines: SessionDoctorLine[] = [];
  const provider = inputs.currentProvider?.toLowerCase();
  const usesLocal = inputs.sessionUsesOllama ?? (provider !== undefined && config.localProviders.includes(provider));

  lines.push({ label: 'Version', status: 'ok', detail: `Code Buddy ${inputs.version}` });
  lines.push({
    label: 'Node.js',
    status: inputs.node.status,
    detail: inputs.node.message,
    ...(inputs.node.status !== 'ok' ? { fix: 'installer une version de Node prise en charge (voir `buddy doctor`)' } : {}),
  });
  lines.push({ label: 'Plateforme', status: 'ok', detail: inputs.platform });

  // Fournisseurs : présence de la clé seulement, jamais sa valeur.
  let anyRemote = inputs.chatGptSignedIn;
  for (const entry of config.providers) {
    const found = entry.env.find((name) => Boolean(inputs.env[name]?.trim()));
    const inUse = provider !== undefined && entry.ids.includes(provider);
    if (found) anyRemote = true;
    if (found) {
      lines.push({ label: entry.label, status: 'ok', detail: `clé présente (${found})${inUse ? ', fournisseur en cours' : ''}` });
    } else if (inUse) {
      lines.push({ label: entry.label, status: 'error', detail: 'clé absente alors que ce fournisseur est en cours', fix: `définir ${entry.env.join(' ou ')} dans l'environnement, ou /model pour changer` });
    } else {
      lines.push({ label: entry.label, status: 'ok', detail: `clé absente (facultative : ${entry.env.join(' ou ')})` });
    }
  }
  lines.push(inputs.chatGptSignedIn
    ? { label: 'ChatGPT (abonnement)', status: 'ok', detail: 'connecté (jeton présent)' }
    : provider === 'chatgpt'
      ? { label: 'ChatGPT (abonnement)', status: 'error', detail: 'non connecté alors que ce fournisseur est en cours', fix: '`buddy login`' }
      : { label: 'ChatGPT (abonnement)', status: 'ok', detail: 'non connecté (facultatif : `buddy login`)' });

  // Ollama.
  const shown = inputs.ollama.models.slice(0, config.ollamaModelsShown);
  const more = inputs.ollama.models.length - shown.length;
  if (inputs.ollama.reachable && inputs.ollama.models.length > 0) {
    lines.push({
      label: 'Ollama',
      status: 'ok',
      detail: `joignable (${inputs.ollama.baseUrl}), ${inputs.ollama.models.length} modèle(s) : ${shown.join(', ')}${more > 0 ? `, +${more}` : ''}`,
    });
  } else if (inputs.ollama.reachable) {
    lines.push({ label: 'Ollama', status: usesLocal ? 'error' : 'warn', detail: `joignable (${inputs.ollama.baseUrl}) mais aucun modèle installé`, fix: '`ollama pull <modèle>` puis /model' });
  } else if (usesLocal) {
    lines.push({ label: 'Ollama', status: 'error', detail: `injoignable (${inputs.ollama.baseUrl}${inputs.ollama.error ? ` : ${inputs.ollama.error}` : ''})`, fix: 'lancer `ollama serve`, ou corriger OLLAMA_HOST' });
  } else if (!anyRemote) {
    lines.push({ label: 'Ollama', status: 'warn', detail: `injoignable (${inputs.ollama.baseUrl}) et aucune clé de fournisseur`, fix: 'lancer `ollama serve`, ou `buddy onboard` pour choisir un fournisseur' });
  } else {
    lines.push({ label: 'Ollama', status: 'ok', detail: `injoignable (${inputs.ollama.baseUrl}), non utilisé par cette session` });
  }

  // Modèle par défaut de la session.
  const model = inputs.currentModel?.trim();
  if (!model) {
    lines.push({ label: 'Modèle', status: 'warn', detail: 'aucun modèle sélectionné', fix: '/model pour en choisir un' });
  } else if (usesLocal) {
    const installed = inputs.ollama.models.some((m) => sameModel(m, model));
    lines.push(installed
      ? { label: 'Modèle', status: 'ok', detail: `${model} installé dans Ollama` }
      : { label: 'Modèle', status: 'error', detail: `${model} absent d'Ollama`, fix: `\`ollama pull ${model}\`, ou /model pour un modèle installé` });
  } else {
    lines.push({ label: 'Modèle', status: 'ok', detail: `${model} via ${inputs.currentProvider ?? 'fournisseur inconnu'} (servi à distance, non vérifié ici)` });
  }

  // Chemins de configuration.
  lines.push({
    label: 'Réglages utilisateur',
    status: 'ok',
    detail: `${inputs.paths.userSettings}${inputs.paths.userSettingsExists ? '' : ' (pas encore créé)'}`,
  });
  lines.push(inputs.paths.projectExists
    ? { label: 'Réglages du projet', status: 'ok', detail: inputs.paths.project }
    : { label: 'Réglages du projet', status: 'warn', detail: `${inputs.paths.project} absent`, fix: '/init pour préparer le projet' });
  lines.push({
    label: 'Surcharge /resume /doctor',
    status: 'ok',
    detail: `${inputs.paths.overlay}${inputs.paths.overlayExists ? '' : ' (absente, valeurs livrées)'}`,
  });

  // Permissions.
  lines.push({
    label: 'Droits du profil',
    status: inputs.profilePermissions.status,
    detail: inputs.profilePermissions.message,
    ...(inputs.profilePermissions.status !== 'ok' ? { fix: inputs.profilePermissions.fixable ? '`buddy doctor --fix`' : 'rendre le dossier inscriptible par vous seul (chmod 700)' } : {}),
  });
  if (inputs.permissionMode) {
    lines.push(inputs.permissionMode === 'bypassPermissions'
      ? { label: 'Mode de permission', status: 'warn', detail: 'bypassPermissions : aucune confirmation', fix: 'Shift+Tab ou /mode pour revenir à un mode avec confirmation' }
      : { label: 'Mode de permission', status: 'ok', detail: inputs.permissionMode });
  }

  // MCP.
  const { configured, connected, tools, warnings } = inputs.mcp;
  if (warnings.length > 0) {
    lines.push({ label: 'MCP', status: 'warn', detail: `configuration partiellement illisible (${warnings.length} avertissement(s))`, fix: '`buddy mcp list` pour le détail' });
  } else if (configured === 0 && connected.length === 0) {
    lines.push({ label: 'MCP', status: 'ok', detail: 'aucun serveur configuré' });
  } else if (connected.length === 0) {
    lines.push({ label: 'MCP', status: 'warn', detail: `${configured} serveur(s) configuré(s), aucun connecté`, fix: '/mcp, puis `buddy mcp list` pour voir les erreurs' });
  } else {
    lines.push({ label: 'MCP', status: 'ok', detail: `${connected.length} connecté(s) sur ${Math.max(configured, connected.length)} : ${connected.join(', ')} (${tools} outils)` });
  }
  return lines;
}

/** Plus petite colonne de détail utilisable : « → » plus un caractère. */
const MIN_DETAIL_COLUMNS = 3;

/**
 * Découpe `text` en lignes d'au plus `room` caractères (au moins 1) : aux
 * espaces, sinon après un « / », sinon net. Une commande entre accents
 * graves reste d'un seul tenant tant qu'elle tient sur une ligne, pour que
 * le rendu Markdown ne décale pas la ligne suivante.
 */
export function wrapDoctorText(text: string, width: number): string[] {
  const room = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
  const out: string[] = [];
  let current = '';
  const push = () => { if (current) out.push(current); current = ''; };
  for (const word of text.match(/`[^`]*`\S*|\S+/g) ?? []) {
    let rest = word;
    const sep = current ? 1 : 0;
    if ([...current].length + sep + [...rest].length <= room) {
      current += (sep ? ' ' : '') + rest;
      continue;
    }
    push();
    while ([...rest].length > room) {
      const chars = [...rest];
      const head = chars.slice(0, room).join('');
      const slash = head.lastIndexOf('/');
      const cut = Math.max(1, slash > room / 3 ? [...head.slice(0, slash + 1)].length : room);
      out.push(chars.slice(0, cut).join(''));
      rest = chars.slice(cut).join('');
    }
    current = rest;
  }
  push();
  return out.length ? out : [''];
}

export interface DoctorReportLayout {
  /** Colonnes disponibles pour le texte du message ; sans valeur, aucune coupure. */
  width?: number;
  /** En dessous, le détail passe sous le libellé au lieu d'une colonne étroite. */
  minDetailColumns?: number;
}

/** Texte du rapport. */
export function formatSessionDoctorReport(lines: readonly SessionDoctorLine[], layout: DoctorReportLayout = {}): string {
  const labelWidth = Math.max(...lines.map((l) => [...l.label].length));
  const statusWidth = Math.max(...Object.values(STATUS_LABEL).map((s) => s.length));
  const indent = ' '.repeat(2 + statusWidth + 2 + labelWidth + 2);
  const width = layout.width && layout.width > 0 ? layout.width : undefined;
  const minDetail = Math.max(MIN_DETAIL_COLUMNS, layout.minDetailColumns ?? MIN_DETAIL_COLUMNS);
  const stacked = width !== undefined && width - indent.length < minDetail;
  const out = ['🩺 Diagnostic Code Buddy', ''];
  for (const line of lines) {
    const status = STATUS_LABEL[line.status].padEnd(statusWidth);
    if (!width) {
      out.push(`  ${status}  ${line.label.padEnd(labelWidth)}  ${line.detail}`);
      if (line.fix) out.push(`${indent}→ ${line.fix}`);
      continue;
    }
    if (stacked) {
      const inner = '    ';
      out.push(`  ${status}  ${line.label}`);
      out.push(...wrapDoctorText(line.detail, Math.max(1, width - inner.length)).map((t) => inner + t));
      if (line.fix) out.push(...wrapDoctorText(`→ ${line.fix}`, Math.max(1, width - inner.length)).map((t, i) => (i ? inner + '  ' : inner) + t));
      continue;
    }
    const room = width - indent.length;
    wrapDoctorText(line.detail, room).forEach((t, i) => out.push(i ? indent + t : `  ${status}  ${line.label.padEnd(labelWidth)}  ${t}`));
    if (line.fix) wrapDoctorText(line.fix, room - 2).forEach((t, i) => out.push(`${indent}${i ? '  ' : '→ '}${t}`));
  }
  const count = (status: SessionDoctorStatus) => lines.filter((l) => l.status === status).length;
  out.push('');
  out.push(`Bilan : ${count('ok')} OK, ${count('warn')} Attention, ${count('error')} Erreur. Diagnostic complet : \`buddy doctor --integrations\`.`);
  return out.join('\n');
}

/** Adresse comparable d'un serveur : protocole, hôte (boucle locale unifiée) et port, sans `/v1`. */
function serverKey(url: string, config: DoctorConfig): string | undefined {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const loopback = config.loopbackHosts.includes(host) ? config.loopbackHosts[0] : host;
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return `${parsed.protocol}//${loopback}:${port}`;
  } catch {
    return undefined;
  }
}

function stripApiSuffix(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/**
 * Ollama à sonder et à qui la session parle. La session vise Ollama si son
 * fournisseur est local, si son URL est sur un port Ollama (`ollamaPorts`),
 * ou si c'est le même serveur que `OLLAMA_HOST` ; on sonde alors l'URL de la
 * session elle-même (localhost, 127.0.0.1 ou un hôte distant du réseau local).
 */
export function resolveOllamaTarget(
  env: NodeJS.ProcessEnv,
  config: DoctorConfig,
  currentProvider?: string,
  currentBaseUrl?: string,
): { baseUrl: string; sessionUsesOllama: boolean } {
  const envUrl = getOllamaBaseUrl(env);
  const provider = currentProvider?.toLowerCase();
  const localProvider = provider !== undefined && config.localProviders.includes(provider);
  const session = currentBaseUrl?.trim() ? stripApiSuffix(currentBaseUrl) : undefined;
  const sessionKey = session ? serverKey(session, config) : undefined;
  if (session && sessionKey) {
    const port = Number(sessionKey.slice(sessionKey.lastIndexOf(':') + 1));
    if (localProvider || config.ollamaPorts.includes(port) || sessionKey === serverKey(envUrl, config)) {
      return { baseUrl: session, sessionUsesOllama: true };
    }
  }
  return { baseUrl: envUrl, sessionUsesOllama: localProvider };
}

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? 'inconnue';
  } catch {
    return 'inconnue';
  }
}

async function probeOllama(baseUrl: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<SessionDoctorInputs['ollama']> {
  try {
    const response = await guardedModelFetch(fetchImpl)(`${baseUrl}/api/tags`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return { baseUrl, reachable: false, models: [], error: `HTTP ${response.status}` };
    const body = await response.json() as { models?: Array<{ name?: string; model?: string }> };
    const models = (body.models ?? []).map((m) => m.name ?? m.model ?? '').filter(Boolean);
    return { baseUrl, reachable: true, models };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const reason = name === 'TimeoutError' || name === 'AbortError' ? `pas de réponse en ${timeoutMs} ms` : 'connexion refusée';
    return { baseUrl, reachable: false, models: [], error: reason };
  }
}

export interface CollectSessionDoctorOptions {
  cwd?: string;
  currentModel?: string;
  currentProvider?: string;
  /** URL de l'API réellement utilisée par la session (`getCurrentBaseUrl()`). */
  currentBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  config?: SessionCommandsConfig;
  /** Largeur du terminal ; la gouttière du message (`messageGutterColumns`) est déduite. */
  columns?: number;
}

/** Collecte les données du rapport, sans processus enfant. */
export async function collectSessionDoctorInputs(options: CollectSessionDoctorOptions = {}): Promise<SessionDoctorInputs> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const config = options.config ?? loadSessionCommandsConfig(env);
  const { checkNodeVersion, checkProfilePermissions } = await import('./index.js');

  let chatGptSignedIn = false;
  try {
    const { hasCodexCredentials } = await import('../providers/codex-oauth.js');
    chatGptSignedIn = hasCodexCredentials();
  } catch { /* module absent : non connecté */ }

  let permissionMode: string | undefined;
  try {
    const { getPermissionModeManager } = await import('../security/permission-modes.js');
    permissionMode = getPermissionModeManager().getMode();
  } catch { /* indisponible hors session */ }

  const mcp: SessionDoctorInputs['mcp'] = { configured: 0, connected: [], tools: 0, warnings: [] };
  try {
    const { loadMCPConfigReadOnly } = await import('../mcp/config.js');
    const result = loadMCPConfigReadOnly({ cwd });
    mcp.configured = result.servers.length;
    mcp.warnings = result.warnings;
  } catch (error) {
    mcp.warnings = [error instanceof Error ? error.message : String(error)];
  }
  try {
    const { getMCPManager } = await import('../codebuddy/tools.js');
    const manager = getMCPManager();
    const tools = manager.getTools();
    mcp.connected = [...new Set([...manager.getServers(), ...tools.map((t) => t.serverName)])].sort();
    mcp.tools = tools.length;
  } catch { /* gestionnaire non chargé : rien de connecté */ }

  const home = homedir();
  const userSettings = join(home, '.codebuddy', 'user-settings.json');
  const project = join(cwd, '.codebuddy');
  const overlay = sessionCommandsOverlayPath(env);
  const target = resolveOllamaTarget(env, config.doctor, options.currentProvider, options.currentBaseUrl);

  return {
    env,
    version: readPackageVersion(),
    node: checkNodeVersion(),
    platform: `${process.platform} ${arch()} (noyau ${release()})`,
    ...(options.currentModel ? { currentModel: options.currentModel } : {}),
    ...(options.currentProvider ? { currentProvider: options.currentProvider } : {}),
    chatGptSignedIn,
    ollama: await probeOllama(target.baseUrl, config.doctor.ollamaTimeoutMs, options.fetchImpl ?? fetch),
    paths: {
      userSettings,
      userSettingsExists: existsSync(userSettings),
      project,
      projectExists: existsSync(project),
      overlay,
      overlayExists: existsSync(overlay),
    },
    profilePermissions: checkProfilePermissions(),
    ...(permissionMode ? { permissionMode } : {}),
    mcp,
    sessionUsesOllama: target.sessionUsesOllama,
  };
}

/** Rapport complet pour `/doctor`. */
export async function runSessionDoctor(options: CollectSessionDoctorOptions = {}): Promise<{ text: string; lines: SessionDoctorLine[] }> {
  const config = options.config ?? loadSessionCommandsConfig(options.env ?? process.env);
  const inputs = await collectSessionDoctorInputs({ ...options, config });
  const lines = buildSessionDoctorLines(inputs, config.doctor);
  const width = options.columns ? options.columns - config.doctor.messageGutterColumns : undefined;
  return {
    text: formatSessionDoctorReport(lines, { ...(width ? { width } : {}), minDetailColumns: config.doctor.wrapMinDetailColumns }),
    lines,
  };
}
