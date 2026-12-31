/**
 * HomeView — the calm empty-state of the NewShell (behind COWORK_NEW_SHELL).
 * See cowork/REDESIGN.md § "Home = one input box + recent sessions + quick
 * chips".
 *
 * Slice 2 gave the calm layout; slice 3 wires the "one input box": typing a
 * goal and pressing Enter starts a real session with that first message
 * (the same startSession path WelcomeView uses), then NewShell swaps Home
 * for the live chat. Quick chips prefill the input or open the matching
 * surface; recent sessions resume.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Clapperboard, FileText, FolderOpen, Hammer, Image as ImageIcon, Presentation, Radio, Table2, Telescope } from 'lucide-react';
import { useAppStore } from '../store';
import { runGuardedNavigation } from '../store/navigation-guards';
import { useIPC } from '../hooks/useIPC';
import { ModelChip } from './composer/ModelChip';
import { ModeSegment, useComposerMode } from './composer/ModeSegment';
import { getInitialSessionTitle } from '../../shared/session-title';
import { AGENT_RECIPES } from './agent-recipes';
import type { Session } from '../types';
import { LivingBriefing } from './LivingBriefing';
import { MaisonHomeCard } from './home/MaisonHomeCard';
import { ScreenHelpButton } from './ScreenHelpButton';
import { isSubmitEnter } from '../utils/submit-key';

/** Genspark-style agent tiles: each studio is ONE click from Home. */
interface StudioTile {
  /** Clé i18n `homeView.tiles.<id>`. */
  id: string;
  /** Libellé anglais par défaut. */
  label: string;
  icon: typeof Presentation;
  /** Infobulle anglaise par défaut, clé `homeView.tileHints.<id>`. */
  hint?: string;
  /** `seed` = the Home composer's current text, carried into the studio. */
  run: (s: ReturnType<typeof useAppStore.getState>, seed: string | null) => void;
}

const STUDIO_TILES: StudioTile[] = [
  { id: 'app', label: 'App', icon: Hammer, run: (s) => s.setPrimaryView('studio') },
  { id: 'deck', label: 'Deck', icon: Presentation, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('deck'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'sheet', label: 'Sheet', icon: Table2, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('sheet'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'document', label: 'Document', icon: FileText, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('doc'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'pod', label: 'Pod', icon: Radio, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('pod'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'image', label: 'Image', icon: ImageIcon, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('image'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'video', label: 'Video', icon: Clapperboard, run: (s, seed) => { s.setCreationsSeed(seed); s.setCreationsTab('video'); s.setPrimaryView('atelier', 'creations'); } },
  { id: 'drive', label: 'Drive', icon: FolderOpen, run: (s) => { s.setCreationsTab('drive'); s.setPrimaryView('atelier', 'creations'); } },
  // Recette du 11/10 (DEF-08) : cette tuile lance la recherche large (lanceur + plan), pas la
  // recherche de conversations de la loupe du haut ; nom et icône distincts pour ne plus les confondre.
  { id: 'research', label: 'Research', icon: Telescope, hint: 'Wide research + planning flow', run: (s) => s.setShowLiveLauncher(true) },
];

function RecentSessions({
  sessions,
  onOpen,
}: {
  sessions: Session[];
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (sessions.length === 0) return null;
  return (
    <div className="w-full max-w-xl" data-testid="home-recents">
      <div className="text-xs uppercase tracking-wider text-muted-foreground mb-2">
        {t('homeView.recentSessions', 'Recent sessions')}
      </div>
      <div className="flex flex-col gap-1">
        {sessions.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => onOpen(s.id)}
            className="text-left rounded-md border border-border bg-background hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background px-3 py-2"
          >
            <div className="text-sm font-medium truncate">{s.title || t('homeView.untitled', 'Untitled')}</div>
            {s.cwd && (
              <div className="text-xs text-muted-foreground truncate">{s.cwd}</div>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

export function HomeView() {
  const { t } = useTranslation();
  const sessions = useAppStore((s) => s.sessions);
  const setActiveSession = useAppStore((s) => s.setActiveSession);
  const setPrimaryView = useAppStore((s) => s.setPrimaryView);
  const workingDir = useAppStore((s) => s.workingDir);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const { startSession } = useIPC();
  const { value: composerMode, change: changeComposerMode } = useComposerMode();

  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const householdRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // React derives mouseenter from mouseout on the PREVIOUS control, even
    // outside this card. Capture both native paths before React synthesizes
    // the hover hint. Focus, blur, clicks and CSS hover styles remain available.
    const preventHouseholdHoverHint = (event: MouseEvent) => {
      const target = event.type === 'mouseout' ? event.relatedTarget : event.target;
      if (target instanceof Node && householdRef.current?.contains(target)) {
        event.stopPropagation();
      }
    };
    document.addEventListener('mouseover', preventHouseholdHoverHint, true);
    document.addEventListener('mouseout', preventHouseholdHoverHint, true);
    return () => {
      document.removeEventListener('mouseover', preventHouseholdHoverHint, true);
      document.removeEventListener('mouseout', preventHouseholdHoverHint, true);
    };
  }, []);

  // Consume a one-shot composer seed (e.g. « utiliser ce média dans le chat »
  // from the media library).
  const chatComposerSeed = useAppStore((s) => s.chatComposerSeed);
  const setChatComposerSeed = useAppStore((s) => s.setChatComposerSeed);
  useEffect(() => {
    if (chatComposerSeed) {
      setPrompt(chatComposerSeed);
      setChatComposerSeed(null);
      inputRef.current?.focus();
    }
  }, [chatComposerSeed, setChatComposerSeed]);

  // Geste confirmé une fois, avant toute mutation : refusé, ni la session ni Accueil ne changent.
  const resume = (id: string) => {
    runGuardedNavigation(() => {
      setActiveSession(id);
      setPrimaryView('threads', 'chat');
    });
  };

  // The one input box: start a real session with this first message. Once the
  // session is active, NewShell swaps Home for DockWorkspace automatically.
  const send = async () => {
    const text = prompt.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    try {
      const session = await startSession(
        getInitialSessionTitle(text),
        composerMode === 'act' ? text : `${t(`composer.${composerMode}Prompt`)}\n\n${text}`,
        workingDir || undefined,
        activeProjectId ?? undefined,
        false,
        { permissionMode: composerMode === 'act' ? undefined : 'plan' }
      );
      if (session) {
        if (composerMode !== 'act') {
          const tags = [...(session.tags ?? []).filter((tag) => !tag.startsWith('composer:')), `composer:${composerMode}`];
          useAppStore.getState().updateSession(session.id, { tags });
          void window.electronAPI?.session?.updateSettings?.(session.id, { tags });
        }
        setPrompt('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSubmitEnter(e)) {
      e.preventDefault();
      void send();
    }
  };

  const prefill = (text: string) => {
    setPrompt(text);
    inputRef.current?.focus();
  };

  const recents = sessions
    .filter((s) => !s.archived)
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 5);

  // A rotating handful of ready-to-run missions (Genspark recipes) — clicking
  // one drops its prompt into the input so the user only fills the <…> bits.
  // Le catalogue garde ses textes anglais par défaut ; l'accueil les affiche
  // (et dépose l'invite) dans la langue de l'interface via `recipes.items.<id>`.
  const missions = useMemo(
    () =>
      AGENT_RECIPES.slice(0, 6).map((r) => ({
        ...r,
        title: t(`recipes.items.${r.id}.title`, r.title),
        description: t(`recipes.items.${r.id}.description`, r.description),
        prompt: t(`recipes.items.${r.id}.prompt`, r.prompt),
      })),
    [t]
  );

  return (
    <div
      className="relative h-full min-h-0 overflow-auto flex flex-col items-center gap-6 p-5 sm:p-8"
      data-testid="home-view"
    >
      <div className="absolute right-4 top-4 z-10">
        <ScreenHelpButton screenId="work-home" />
      </div>
      <LivingBriefing sessions={sessions} onOpenMissionControl={() => setPrimaryView('fleet')} />

      <div className="text-center">
        <h1 className="text-2xl font-semibold">{t('homeView.title', 'What would you like to do?')}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {t('homeView.subtitle', 'Tell Code Buddy — it codes, searches, and creates in your folder.')}
        </p>
      </div>

      {/* One input box — the center of gravity (REDESIGN.md § Home). */}
      <form
        className="w-full max-w-3xl"
        data-testid="home-composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <div className="rounded-2xl border border-border bg-background p-2 shadow-soft focus-within:border-accent transition-colors">
          <div className="mb-2 flex flex-wrap items-start gap-2 px-2" data-testid="home-composer-controls">
            <ModelChip disabled={submitting} />
            <ModeSegment value={composerMode} disabled={submitting} onChange={(mode) => {
              void changeComposerMode(mode).then((ok) => { if (!ok) throw new Error('Mode switch refused'); }).catch(() => useAppStore.getState().setGlobalNotice({ id: 'home-mode-failed', type: 'warning', message: t('composer.modeFailed') }));
            }} />
          </div>
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={onKeyDown}
              rows={2}
              placeholder={t('homeView.placeholder', 'e.g. fix the login bug, or create a dashboard…')}
              aria-label={t('homeView.inputLabel', 'Your request')}
              aria-describedby="home-input-hint"
              className="flex-1 resize-none bg-transparent px-2 py-1.5 text-sm focus:outline-none"
              data-testid="home-input"
            />
            <button
              type="submit"
              disabled={!prompt.trim() || submitting}
              className="shrink-0 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              data-testid="home-send"
              aria-busy={submitting || undefined}
              aria-label={submitting ? t('homeView.sending', 'Sending…') : undefined}
            >
              {submitting ? '…' : t('homeView.send', 'Send')}
            </button>
          </div>
        </div>
        <p id="home-input-hint" className="mt-1 px-2 text-xs text-muted-foreground" data-testid="home-key-hint">
          {t('homeView.keyHint', 'Enter to send · Shift+Enter for a new line')}
        </p>
      </form>

      {/* Genspark-style agent row: every studio is one click away; the typed
          subject travels with the click (creationsSeed). */}
      <div className="w-full max-w-xl flex flex-wrap justify-center gap-2" data-testid="home-studios">
        {STUDIO_TILES.map(({ id, label, icon: Icon, hint, run }) => (
          <button
            key={id}
            type="button"
            title={hint ? t(`homeView.tileHints.${id}`, hint) : undefined}
            data-testid={`home-tile-${id}`}
            onClick={() => run(useAppStore.getState(), prompt.trim() || null)}
            className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-background hover:border-accent hover:bg-accent/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background px-4 py-3 min-w-[72px]"
          >
            <Icon className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <span className="text-xs">{t(`homeView.tiles.${id}`, label)}</span>
          </button>
        ))}
        {prompt.trim() ? (
          <div className="w-full text-center text-xs text-muted-foreground">
            {t('homeView.topicTravels', 'Your topic will travel with the studio you pick.')}
          </div>
        ) : null}
      </div>

      {/* Ready-to-run missions (agent-recipes catalogue, previously dormant). */}
      <div className="w-full max-w-xl" data-testid="home-missions">
        <div className="text-xs uppercase tracking-wider text-muted-foreground mb-2">
          {t('homeView.readyMissions', 'Ready-made missions')}
        </div>
        <div className="flex flex-wrap gap-2">
          {missions.map((r) => (
            <button
              key={r.id}
              type="button"
              title={r.description}
              onClick={() => prefill(r.prompt)}
              className="rounded-full border border-border bg-background hover:border-accent hover:bg-accent/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background px-3 py-1.5 text-xs"
            >
              <span className="mr-1" aria-hidden="true">{r.emoji}</span>
              {r.title}
            </button>
          ))}
        </div>
      </div>

      <RecentSessions sessions={recents} onOpen={resume} />

      {/* Household context is secondary to the request and action choices.
          Keep its explanatory hints on explicit keyboard focus: pointer travel
          across the large card must not raise a popover over the composer.
          Scope this to Home rather than changing tooltips in other screens. */}
      <div
        className="w-full max-w-xl"
        ref={householdRef}
      >
        <MaisonHomeCard />
      </div>
    </div>
  );
}
