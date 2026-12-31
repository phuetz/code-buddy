/**
 * Une surcouche qui porte une saisie non enregistrée ou une opération en cours déclare une garde de
 * navigation tant que `active` est vrai (E7, reprise 4). Voir `store/navigation-guards.ts`.
 */
import { useEffect, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { setNavigationBlocker } from '../store/navigation-guards';

export function useNavigationBlocker(active: boolean): void {
  const id = useId();
  const { t } = useTranslation();
  const message = active ? t('navigation.discardDraft') : null;
  useEffect(() => {
    setNavigationBlocker(id, message);
    return () => setNavigationBlocker(id, null);
  }, [id, message]);
}
