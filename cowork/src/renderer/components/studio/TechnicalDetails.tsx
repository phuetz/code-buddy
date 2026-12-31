/**
 * Bloc « Détails techniques » replié d'App Studio : le diagnostic d'origine (message d'un service,
 * code de sortie, journal), affiché tel quel et jamais traduit — c'est voulu. Le corps de l'écran,
 * lui, n'affiche qu'une phrase traduite au rendu ; ce bloc garde ce qui permet de comprendre l'échec.
 */
import { useTranslation } from 'react-i18next';

export interface TechnicalDetailsProps {
  /** Diagnostic brut ; rien n'est rendu s'il est vide. */
  raw: string | null | undefined;
  testId: string;
  className?: string;
  /** Titre du bloc, déjà traduit (défaut : « Technical details » dans la langue active). */
  summary?: string;
}

export function TechnicalDetails({ raw, testId, className, summary }: TechnicalDetailsProps) {
  const { t } = useTranslation();
  if (!raw) return null;
  return (
    <details data-testid={testId} className={className ?? 'mt-1 text-[11px] text-muted-foreground'}>
      <summary className="cursor-pointer">{summary ?? t('studioChat.error.details', 'Technical details')}</summary>
      <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap rounded bg-background p-2 font-mono text-[11px] text-foreground">{raw}</pre>
    </details>
  );
}
