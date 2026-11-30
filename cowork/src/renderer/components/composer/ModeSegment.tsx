import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppStore } from '../../store';
import type { PermissionMode } from '../../types';

export type ComposerMode = 'discuss' | 'plan' | 'act';
interface ModeSegmentProps {
  value: ComposerMode;
  onChange: (mode: ComposerMode) => void;
  disabled?: boolean;
  testIdPrefix?: string;
}

export function ModeSegment({ value, onChange, disabled = false, testIdPrefix = 'composer-mode' }: ModeSegmentProps) {
  const { t } = useTranslation();
  return (
    <div role="group" aria-label={t('composer.modeLabel')} className="inline-flex rounded-lg border border-border p-0.5" data-testid="mode-segment">
      {(['discuss', 'plan', 'act'] as const).map((mode) => (
        <button key={mode} type="button" disabled={disabled} aria-pressed={value === mode} data-testid={`${testIdPrefix}-${mode === 'act' && testIdPrefix === 'studio-mode' ? 'build' : mode}`}
          onClick={() => onChange(mode)} className={`rounded-md px-2 py-1 text-xs disabled:opacity-50 ${value === mode ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-surface-hover'}`}>
          {t(`composer.${mode}`)}
        </button>
      ))}
    </div>
  );
}

export function useComposerMode() {
  const session = useAppStore((s) => s.sessions.find((item) => item.id === s.activeSessionId));
  const permission = useAppStore((s) => s.permissionMode);
  const [homeMode, setHomeMode] = useState<ComposerMode>('plan');
  const effectivePermission = session?.permissionMode ?? permission;
  const value: ComposerMode = effectivePermission === 'plan'
    ? session ? session.tags?.includes('composer:discuss') ? 'discuss' : 'plan' : homeMode
    : 'act';
  const change = async (mode: ComposerMode) => {
    const state = useAppStore.getState();
    // Act restores normal confirmations, never escalates to bypassPermissions.
    const permissionMode: PermissionMode = mode === 'act' ? 'default' : 'plan';
    const tags = [...(session?.tags ?? []).filter((tag) => !tag.startsWith('composer:')), `composer:${mode}`];
    if (session) {
      if (!await window.electronAPI?.session?.updateSettings(session.id, { permissionMode, tags })) return false;
      state.updateSession(session.id, { permissionMode, tags });
    } else {
      if (!window.electronAPI?.permission?.setMode) return false;
      await window.electronAPI.permission.setMode(permissionMode);
    }
    setHomeMode(mode);
    state.setPermissionMode(permissionMode);
    return true;
  };
  return { value, change };
}

export function SessionModeSegment({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation();
  const { value, change } = useComposerMode();
  const setNotice = useAppStore((s) => s.setGlobalNotice);
  return <ModeSegment value={value} disabled={disabled} onChange={(mode) => {
    void change(mode).then((ok) => {
      if (!ok) throw new Error('Mode switch refused');
    }).catch(() => setNotice({ id: 'composer-mode-failed', type: 'warning', message: t('composer.modeFailed') }));
  }} />;
}
