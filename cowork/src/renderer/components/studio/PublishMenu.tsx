import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, FolderOpen, Github, Loader2, Package, Rocket, Upload, type LucideIcon } from 'lucide-react';

export interface PublishMenuProps {
  /** Sans dossier de projet, aucune des quatre voies ne peut partir. */
  disabled?: boolean;
  zipBusy?: boolean;
  siteBusy?: boolean;
  githubBusy?: boolean;
  onZip: () => void;
  onSite: () => void;
  onHost: () => void;
  onGithub: () => void;
}

interface Entry {
  id: 'zip' | 'site' | 'host' | 'github';
  testId: string;
  icon: LucideIcon;
  busy: boolean;
  run: () => void;
}

/**
 * Le bouton primaire « Publier… » : une seule porte pour sortir le projet du studio.
 * Quatre voies, du plus simple au plus engageant : une archive, un dossier prêt pour
 * n'importe quel hébergeur, l'hébergeur lui-même (essai puis envoi), GitHub.
 */
export function PublishMenu({ disabled = false, zipBusy = false, siteBusy = false, githubBusy = false, onZip, onSite, onHost, onGithub }: PublishMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const entries: Entry[] = [
    { id: 'zip', testId: 'studio-export-zip', icon: Package, busy: zipBusy, run: onZip },
    { id: 'site', testId: 'studio-export-site', icon: FolderOpen, busy: siteBusy, run: onSite },
    { id: 'host', testId: 'studio-deploy', icon: Rocket, busy: false, run: onHost },
    { id: 'github', testId: 'studio-github-push', icon: Github, busy: githubBusy, run: onGithub },
  ];

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    return () => document.removeEventListener('mousedown', closeOutside);
  }, [open]);

  // Le focus passe à la première entrée à l'ouverture (clavier et lecteur d'écran).
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  }, [open]);

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = (index + 1) % items.length;
    else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <div className="relative" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={t('studio.publishTitle', 'Publish this project: archive, site folder, host or GitHub')}
        data-testid="studio-publish"
        className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
      >
        <Upload className="h-4 w-4" aria-hidden="true" />
        {t('studio.publish', 'Publish…')}
        <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('studio.publishMenu.label', 'Publish')}
          data-testid="studio-publish-menu"
          onKeyDown={onMenuKeyDown}
          className="absolute right-0 top-full z-50 mt-1 w-72 rounded-lg border border-border bg-surface p-1 shadow-xl"
        >
          {entries.map(({ id, testId, icon: Icon, busy, run }) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              data-testid={testId}
              disabled={disabled || busy}
              onClick={() => {
                close(false);
                run();
              }}
              className="flex w-full items-start gap-2 rounded-md px-3 py-2 text-left text-xs text-foreground hover:bg-muted focus:bg-muted focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" aria-hidden="true" /> : <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
              <span className="min-w-0">
                <span className="block font-medium">{t(`studio.publishMenu.${id}`)}</span>
                <span className="block text-muted-foreground">{busy ? t(`studio.publishMenu.${id}Busy`) : t(`studio.publishMenu.${id}Hint`)}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
