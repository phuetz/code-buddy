import { frenchMaisonText, type MaisonTranslate, presentMaisonMeal } from './home/maison-model.js';
import type { Session } from '../types';
import type { ActivityEntry } from './activity-feed-helpers';
import type { AutonomySnapshot } from './os-panels/autonomy-queue-model.js';
import type { OsAutonomyBriefingPayload } from '../../shared/autonomy-briefing-ipc.js';
import type { MaisonSnapshotPayload } from '../../shared/maison-ipc.js';

const FALLBACK_WINDOW_MS = 18 * 60 * 60 * 1000;
const ACTIVE_PRESENCE_MS = 15 * 60 * 1000;
const MAX_MOMENTS = 5;

export type BriefingMomentTone = 'success' | 'memory' | 'warning' | 'neutral';

export interface BriefingMoment {
  id: string;
  title: string;
  detail?: string;
  at: number;
  source: string;
  tone: BriefingMomentTone;
}

export interface BriefingStat {
  label: string;
  value: number;
  tone: 'default' | 'success' | 'warning';
}

export interface LivingBriefingModel {
  greeting: string;
  headline: string;
  summary: string;
  sourceLabel: string;
  daemonLabel: string;
  daemonTone: 'live' | 'paused' | 'unknown';
  stats: BriefingStat[];
  moments: BriefingMoment[];
  nextFocus: { title: string; reason: string } | null;
  hasNewWork: boolean;
  artifactPath: string | null;
  spokenText: string;
  maisonCue: MaisonBriefingCue | null;
}

export interface MaisonBriefingCue {
  label: string;
  detail: string;
  tone: 'calm' | 'active' | 'warning';
  spokenText: string;
}

export interface LivingBriefingInput {
  now: number;
  activities: ActivityEntry[];
  sessions: Session[];
  snapshot: AutonomySnapshot | null;
  daemonRunning: boolean | null;
  artifact: OsAutonomyBriefingPayload | null;
  maison?: MaisonSnapshotPayload | null;
}

function dayLabel(payload: MaisonSnapshotPayload, tr: MaisonTranslate): string {
  const day = payload.snapshot.day;
  if (day?.kind === 'holiday') return day.holidayName ? tr('livingBriefing.namedHoliday', "Jour férié : {{name}}", { name: day.holidayName }) : tr('livingBriefing.holiday', "Jour férié");
  if (day?.kind === 'weekend') return tr('livingBriefing.weekend', "Week-end");
  if (day?.kind === 'workday') return tr('livingBriefing.workday', "Journée de travail");
  return tr('livingBriefing.unknownDay', "Journée à confirmer");
}

/** Assemble factual household context without calling a model or inferring availability. */
export function buildMaisonBriefingCue(
  payload: MaisonSnapshotPayload | null | undefined,
  tr: MaisonTranslate = frenchMaisonText,
): MaisonBriefingCue | null {
  if (!payload || payload.status !== 'ready') return null;
  const mode = payload.snapshot.mode;
  const dueCount = payload.activeTimers.filter((timer) => timer.state === 'due').length;
  const runningCount = payload.activeTimers.length - dueCount;
  // Treat the renderer payload as untrusted defense-in-depth: an older main
  // process must not make private food-profile metadata visible in guest mode.
  const unknownFoodRules = mode === 'guests' ? 0 : payload.foodProfile.unknownCount;
  const foodNote = unknownFoodRules > 0
    ? tr('livingBriefing.foodUnknown', " {{count}} contrainte alimentaire reste à confirmer.", { count: unknownFoodRules })
    : '';

  if (dueCount > 0) {
    return {
      label: dueCount === 1 ? tr('livingBriefing.timerDue', "Un minuteur est terminé") : tr('livingBriefing.timersDue', "{{count}} minuteurs sont terminés", { count: dueCount }),
      detail: tr('livingBriefing.confirmTimerNote', "Une confirmation explicite arrêtera la répétition.{{note}}", { note: foodNote }),
      tone: 'warning',
      spokenText: dueCount === 1
        ? tr('livingBriefing.timerSpoken', "Un minuteur de cuisine est terminé et attend ta confirmation.")
        : tr('livingBriefing.timersSpoken', "{{count}} minuteurs de cuisine sont terminés et attendent ta confirmation.", { count: dueCount }),
    };
  }

  if (mode === 'silent' || mode === 'rest' || mode === 'focus') {
    const presentation = mode === 'silent'
      ? [tr('livingBriefing.silent', "Maison silencieuse"), tr('livingBriefing.silentDetail', "Aucune initiative sonore tant que tu ne réactives pas la voix.")]
      : mode === 'rest'
        ? [tr('livingBriefing.rest', "Repos protégé"), tr('livingBriefing.restDetail', "Les suggestions spontanées restent en attente.")]
        : [tr('livingBriefing.focus', "Concentration protégée"), tr('livingBriefing.focusDetail', "Seules les demandes directes passent au premier plan.")];
    return {
      label: presentation[0]!,
      detail: `${presentation[1]}${foodNote}`,
      tone: 'calm',
      spokenText: presentation[1]!,
    };
  }

  if (mode === 'guests') {
    const timerNote = runningCount > 0
      ? tr('livingBriefing.timersActive', " {{count}} minuteur reste actif.", { count: runningCount })
      : '';
    return {
      label: tr('livingBriefing.guests', "Mode invités actif"),
      detail: tr('livingBriefing.guestsNote', "Les détails personnels restent masqués.{{note}}", { note: timerNote }),
      tone: 'calm',
      spokenText: tr('livingBriefing.guestsSpoken', "Le mode invités est actif et les détails personnels restent masqués."),
    };
  }

  if (mode === 'away') {
    return {
      label: tr('livingBriefing.away', "Maison en veille discrète"),
      detail: tr('livingBriefing.awayNote', "La présence locale n’est pas supposée.{{note}}", { note: foodNote }),
      tone: 'calm',
      spokenText: tr('livingBriefing.awaySpoken', "La maison reste en veille discrète sans supposer ta présence."),
    };
  }

  const meal = presentMaisonMeal(payload.snapshot.nextMeal, tr);
  const schedule = meal
    ? `${meal.title}${meal.whenLabel ? ` · ${meal.whenLabel}` : ''}`
    : tr('livingBriefing.noMeal', "Aucun repas n’est encore planifié.");
  const lightDay = mode === 'free-day'
    || payload.snapshot.day?.kind === 'weekend'
    || payload.snapshot.day?.kind === 'holiday';
  const label = lightDay ? tr('livingBriefing.lightDay', "Journée légère") : tr('livingBriefing.normalHome', "Maison au rythme normal");
  const timerNote = runningCount > 0
    ? tr('livingBriefing.kitchenTimers', " {{count}} minuteur de cuisine actif.", { count: runningCount })
    : '';
  return {
    label,
    detail: `${dayLabel(payload, tr)} · ${schedule}${timerNote}${foodNote}`,
    tone: runningCount > 0 ? 'active' : 'calm',
    spokenText: meal
      ? tr('livingBriefing.mealSpoken', "{{label}}. Le prochain repas prévu est {{meal}}.", { label, meal: meal.title })
      : tr('livingBriefing.homeSpoken', "{{label}}. Rien d’urgent n’est prévu côté maison.", { label }),
  };
}

function greetingFor(now: number, tr: MaisonTranslate): string {
  const hour = new Date(now).getHours();
  if (hour < 5) return tr('livingBriefing.evening', "Bonsoir");
  if (hour < 12) return tr('livingBriefing.morning', "Bonjour");
  if (hour < 18) return tr('livingBriefing.afternoon', "Bon après-midi");
  return tr('livingBriefing.evening', "Bonsoir");
}

function fallbackSourceLabel(now: number, tr: MaisonTranslate): string {
  const hour = new Date(now).getHours();
  if (hour >= 5 && hour < 12) return tr('livingBriefing.sinceEvening', "Depuis hier soir");
  if (hour >= 12 && hour < 18) return tr('livingBriefing.sinceMorning', "Depuis ce matin");
  return tr('livingBriefing.lastHours', "Ces 18 dernières heures");
}

function isFiniteTimestamp(value: string | number | undefined): value is string | number {
  if (value === undefined) return false;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed);
}

function timestamp(value: string | number): number {
  return typeof value === 'number' ? value : Date.parse(value);
}

function clean(value: string | undefined): string | undefined {
  const normalized = value?.replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 240) : undefined;
}

function activityTone(type: string): BriefingMomentTone {
  if (type.includes('failed') || type.includes('error')) return 'warning';
  if (type === 'memory.added') return 'memory';
  if (
    type.endsWith('.completed')
    || type === 'task.complete'
    || type === 'workflow.run'
    || type === 'session.end'
  ) return 'success';
  return 'neutral';
}

function activityIsRelevant(entry: ActivityEntry): boolean {
  return entry.type !== 'gui.action'
    && entry.type !== 'session.start'
    && entry.type !== 'fleet.chatSession.turn';
}

function outcomeTone(outcome: string): BriefingMomentTone {
  if (outcome === 'error' || outcome === 'failed' || outcome === 'blocked') return 'warning';
  if (outcome === 'self_improved') return 'memory';
  if (outcome === 'completed' || outcome === 'goal_complete') return 'success';
  return 'neutral';
}

function outcomeLabel(outcome: string, tr: MaisonTranslate): string {
  const labels: Record<string, string> = {
    blocked: tr('livingBriefing.outcomeBlocked', "Point laissé en revue"),
    completed: tr('livingBriefing.outcomeCompleted', "Mission terminée"),
    error: tr('livingBriefing.outcomeError', "Passage interrompu"),
    failed: tr('livingBriefing.outcomeFailed', "Passage à vérifier"),
    goal_complete: tr('livingBriefing.outcomeGoalComplete', "Objectif atteint"),
    goal_continued: tr('livingBriefing.outcomeGoalContinued', "Objectif poursuivi"),
    idle: tr('livingBriefing.outcomeIdle', "Veille active"),
    self_improved: tr('livingBriefing.outcomeImproved', "Amélioration retenue"),
  };
  return labels[outcome] ?? tr('livingBriefing.outcomeOther', "Passage autonome");
}

function dedupeMoments(moments: BriefingMoment[]): BriefingMoment[] {
  const seen = new Set<string>();
  return moments
    .sort((left, right) => right.at - left.at)
    .filter((moment) => {
      const key = `${moment.title.toLocaleLowerCase()}:${(moment.detail ?? '').toLocaleLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_MOMENTS);
}

function activePresenceCount(snapshot: AutonomySnapshot | null, now: number): number {
  if (!snapshot) return 0;
  return Object.values(snapshot.presence).filter((presence) => {
    if (presence.status === 'offline' || !isFiniteTimestamp(presence.lastSeen)) return false;
    return now - timestamp(presence.lastSeen) <= ACTIVE_PRESENCE_MS;
  }).length;
}

function nextQueueFocus(snapshot: AutonomySnapshot | null, tr: MaisonTranslate): { title: string; reason: string } | null {
  if (!snapshot) return null;
  const statusRank = (status: string) => {
    if (['in_progress', 'claimed', 'running'].includes(status)) return 0;
    if (['completed', 'done'].includes(status)) return 2;
    return 1;
  };
  const priorityRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  const task = [...snapshot.tasks]
    .filter((item) => statusRank(item.status) < 2)
    .sort((left, right) => {
      const byStatus = statusRank(left.status) - statusRank(right.status);
      return byStatus || (priorityRank[left.priority] ?? 9) - (priorityRank[right.priority] ?? 9);
    })[0];
  if (!task) return null;
  const active = statusRank(task.status) === 0;
  return {
    title: clean(task.title) ?? task.id,
    reason: active ? tr('livingBriefing.queueActive', "Déjà en cours dans la boucle autonome.") : tr('livingBriefing.nextTask', "Prochaine mission {{priority}}.", { priority: task.priority || tr('livingBriefing.planned', 'planifiée') }),
  };
}

function counted(tr: MaisonTranslate, key: string, count: number, singular: string, plural: string): string {
  return tr(`livingBriefing.${key}`, count === 1 ? singular : plural, { count });
}

function fallbackModel(input: LivingBriefingInput, tr: MaisonTranslate): LivingBriefingModel {
  const cutoff = input.now - FALLBACK_WINDOW_MS;
  const activities = input.activities.filter(
    (entry) => entry.timestamp >= cutoff && entry.timestamp <= input.now && activityIsRelevant(entry),
  );
  const recentSessions = input.sessions.filter(
    (session) => !session.archived && session.updatedAt >= cutoff && session.updatedAt <= input.now,
  );
  const recentWorklog = (input.snapshot?.worklog ?? []).filter(
    (entry) => isFiniteTimestamp(entry.date) && timestamp(entry.date) >= cutoff,
  );
  const warningCount = activities.filter((entry) => activityTone(entry.type) === 'warning').length;
  const completedActivityCount = activities.filter((entry) => activityTone(entry.type) === 'success').length;
  const progressCount = completedActivityCount + recentWorklog.length;
  const agents = activePresenceCount(input.snapshot, input.now);

  const moments = dedupeMoments([
    ...recentWorklog.map((entry, index): BriefingMoment => ({
      id: `worklog:${entry.id ?? index}`,
      title: clean(entry.summary) ?? tr('livingBriefing.worklogFallback', "Passage autonome documenté"),
      ...(entry.agent ? { detail: tr('livingBriefing.byAgent', "Par {{agent}}", { agent: entry.agent }) } : {}),
      at: isFiniteTimestamp(entry.date) ? timestamp(entry.date) : input.now,
      source: 'daemon',
      tone: 'success',
    })),
    ...activities.map((entry): BriefingMoment => ({
      id: `activity:${entry.id}`,
      title: clean(entry.title) ?? tr('livingBriefing.activityFallback', "Activité Cowork"),
      ...(clean(entry.description) ? { detail: clean(entry.description) } : {}),
      at: entry.timestamp,
      source: tr('livingBriefing.activitySource', "activité"),
      tone: activityTone(entry.type),
    })),
    ...recentSessions.map((session): BriefingMoment => ({
      id: `session:${session.id}`,
      title: clean(session.title) ?? tr('livingBriefing.sessionFallback', "Session mise à jour"),
      detail: session.status === 'error' ? tr('livingBriefing.sessionError', "Session à reprendre") : tr('livingBriefing.sessionUpdated', "Session Cowork mise à jour"),
      at: session.updatedAt,
      source: 'session',
      tone: session.status === 'error' ? 'warning' : 'neutral',
    })),
  ]);

  const hasNewWork = progressCount + recentSessions.length + warningCount > 0;
  const headline = warningCount > 0
    ? tr('livingBriefing.progressAttention', "J’ai avancé, avec un point à regarder")
    : hasNewWork
      ? tr('livingBriefing.progress', "J’ai avancé pendant ton absence")
      : input.daemonRunning
        ? tr('livingBriefing.calm', "Tout est calme, je veille")
        : input.daemonRunning === false
          ? tr('livingBriefing.ready', "Je suis prêt à reprendre avec toi")
          : tr('livingBriefing.gathering', "Je rassemble le fil de notre travail");
  const summary = hasNewWork
    ? tr('livingBriefing.progressSummary', "{{progress}}, {{sessions}} et {{agents}} en veille.", { progress: counted(tr, 'resultCount', progressCount, '{{count}} avancée concrète', '{{count}} avancées concrètes'),
      sessions: counted(tr, 'sessionCount', recentSessions.length, '{{count}} session mise à jour', '{{count}} sessions mises à jour'),
      agents: counted(tr, 'agentCount', agents, '{{count}} agent', '{{count}} agents'),
    })
    : input.daemonRunning
      ? tr('livingBriefing.activeSummary', "La boucle autonome est active avec {{agents}}. Aucun événement récent n’exige ton attention.", { agents: counted(tr, 'presentCount', agents, '{{count}} agent présent', '{{count}} agents présents') })
      : tr('livingBriefing.noEvents', "Aucun événement récent n’exige ton attention. Le contexte reste prêt pour la prochaine mission.");
  const nextFocus = nextQueueFocus(input.snapshot, tr);
  const spokenText = `${greetingFor(input.now, tr)}. ${headline}. ${summary}${nextFocus ? tr('livingBriefing.nextSpoken', " Prochaine intention : {{title}}.", { title: nextFocus.title }) : ''}`;

  return {
    greeting: greetingFor(input.now, tr),
    headline,
    summary,
    sourceLabel: fallbackSourceLabel(input.now, tr),
    daemonLabel: input.daemonRunning === null ? tr('livingBriefing.stateLoading', "État en cours") : input.daemonRunning ? tr('livingBriefing.loopActive', "Boucle active") : tr('livingBriefing.loopPaused', "Boucle en pause"),
    daemonTone: input.daemonRunning === null ? 'unknown' : input.daemonRunning ? 'live' : 'paused',
    stats: [
      { label: tr('livingBriefing.statProgress', "Avancées"), value: progressCount, tone: progressCount > 0 ? 'success' : 'default' },
      { label: tr('livingBriefing.statSessions', "Sessions"), value: recentSessions.length, tone: 'default' },
      { label: tr('livingBriefing.statAgents', "Agents"), value: agents, tone: agents > 0 ? 'success' : 'default' },
      { label: tr('livingBriefing.statAttention', "À voir"), value: warningCount, tone: warningCount > 0 ? 'warning' : 'default' },
    ],
    moments,
    nextFocus,
    hasNewWork,
    artifactPath: null,
    spokenText,
    maisonCue: null,
  };
}

function artifactModel(input: LivingBriefingInput, artifact: OsAutonomyBriefingPayload, tr: MaisonTranslate): LivingBriefingModel {
  const { brief } = artifact;
  const results = brief.summary.completed + brief.summary.selfImproved;
  const attention = brief.summary.failed + brief.queue.criticalAwaitingOperator;
  const agents = activePresenceCount(input.snapshot, input.now);
  const moments = dedupeMoments([
    ...brief.notableEvents.map((event, index): BriefingMoment => ({
      id: `brief-event:${event.tickNumber}:${index}`,
      title: clean(event.taskTitle) ?? outcomeLabel(event.outcome, tr),
      ...(clean(event.detail) ? { detail: clean(event.detail) } : {}),
      at: isFiniteTimestamp(event.at) ? timestamp(event.at) : input.now,
      source: 'daemon',
      tone: outcomeTone(event.outcome),
    })),
    ...brief.worklog.map((entry): BriefingMoment => ({
      id: `brief-worklog:${entry.id}`,
      title: clean(entry.summary) ?? tr('livingBriefing.worklogResult', "Résultat consigné dans le worklog"),
      ...(entry.agent ? { detail: tr('livingBriefing.byAgent', "Par {{agent}}", { agent: entry.agent }) } : {}),
      at: isFiniteTimestamp(entry.date) ? timestamp(entry.date) : input.now,
      source: 'daemon',
      tone: entry.issues.length > 0 ? 'warning' : 'success',
    })),
  ]);
  const next = brief.opportunities[0];
  const nextFocus = next
    ? { title: clean(next.title) ?? tr('livingBriefing.opportunity', "Opportunité à examiner"), reason: clean(next.safeNextStep) ?? next.reason }
    : nextQueueFocus(input.snapshot, tr);
  const hasNewWork = results + brief.summary.goalContinuations + attention > 0;
  const headline = attention > 0
    ? tr('livingBriefing.handoverAttention', "La relève est prête, avec un point à regarder")
    : results > 0
      ? tr('livingBriefing.progress', "J’ai avancé pendant ton absence")
      : brief.summary.observedTicks > 0
        ? tr('livingBriefing.watchCalm', "J’ai veillé, tout est resté calme")
        : tr('livingBriefing.handoverReady', "La relève est prête");
  const summary = tr('livingBriefing.artifactSummary', "{{ticks}}, {{completed}} et {{improved}}.", { ticks: counted(tr, 'loopCount', brief.summary.observedTicks, '{{count}} passage de la boucle', '{{count}} passages de la boucle'),
    completed: counted(tr, 'completedCount', brief.summary.completed, '{{count}} tâche terminée', '{{count}} tâches terminées'),
    improved: counted(tr, 'improvedCount', brief.summary.selfImproved, '{{count}} amélioration retenue', '{{count}} améliorations retenues') });
  const spokenText = `${greetingFor(input.now, tr)}. ${headline}. ${summary}${nextFocus ? tr('livingBriefing.nextSafeSpoken', " Prochaine intention sûre : {{title}}.", { title: nextFocus.title }) : ''}`;

  return {
    greeting: greetingFor(input.now, tr),
    headline,
    summary,
    sourceLabel: tr('livingBriefing.sourceArtifact', "Relève probante · {{date}}", { date: brief.briefingDate }),
    daemonLabel: input.daemonRunning === null ? tr('livingBriefing.handoverLoaded', "Relève chargée") : input.daemonRunning ? tr('livingBriefing.activeAgents', agents === 1 ? 'Boucle active · {{count}} agent' : 'Boucle active · {{count}} agents', { count: agents }) : tr('livingBriefing.loopPaused', "Boucle en pause"),
    daemonTone: input.daemonRunning === false ? 'paused' : input.daemonRunning ? 'live' : 'unknown',
    stats: [
      { label: tr('livingBriefing.statCompleted', "Terminées"), value: brief.summary.completed, tone: brief.summary.completed > 0 ? 'success' : 'default' },
      { label: tr('livingBriefing.statImproved', "Évolutions"), value: brief.summary.selfImproved, tone: brief.summary.selfImproved > 0 ? 'success' : 'default' },
      { label: tr('livingBriefing.statRunning', "En cours"), value: brief.queue.inProgress, tone: 'default' },
      { label: tr('livingBriefing.statPaid', "Payant"), value: brief.summary.paidModelRuns, tone: brief.summary.paidModelRuns > 0 ? 'warning' : 'default' },
    ],
    moments,
    nextFocus,
    hasNewWork,
    artifactPath: artifact.markdownPath,
    spokenText,
    maisonCue: null,
  };
}

/** Build the visible briefing without inventing data. The daemon artifact wins when available. */
export function buildLivingBriefing(input: LivingBriefingInput, tr: MaisonTranslate = frenchMaisonText): LivingBriefingModel {
  const base = input.artifact ? artifactModel(input, input.artifact, tr) : fallbackModel(input, tr);
  const maisonCue = buildMaisonBriefingCue(input.maison, tr);
  return maisonCue
    ? { ...base, maisonCue, spokenText: `${base.spokenText} ${maisonCue.spokenText}` }
    : base;
}
