import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Cpu } from 'lucide-react';
import { useAppStore } from '../../store';
import type { ProviderModelInfo } from '../../types';

interface ModelChipProps {
  hasImage?: boolean;
  disabled?: boolean;
  onVisionChange?: (supported: boolean | null) => void;
  /** Incrémenté par le parent pour ouvrir la liste (ex. « Vérifier le modèle » après une erreur). */
  openSignal?: number;
}

/** Composer model picker. All model changes go through the existing IPC bridge. */
export function ModelChip({ hasImage = false, disabled = false, onVisionChange, openSignal = 0 }: ModelChipProps) {
  const { t } = useTranslation();
  const config = useAppStore((s) => s.appConfig);
  const sessionId = useAppStore((s) => s.activeSessionId);
  const model = useAppStore((s) => s.sessions.find((item) => item.id === s.activeSessionId)?.model ?? s.appConfig?.model ?? '');
  const [open, setOpen] = useState(false);
  const [visionOnly, setVisionOnly] = useState(false);
  const [supportsVision, setSupportsVision] = useState<boolean | null>(null);
  const [models, setModels] = useState<Array<ProviderModelInfo & { vision: boolean }>>([]);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setSupportsVision(null);
    if (!hasImage || !model || !window.electronAPI?.model?.capabilities) return;
    let cancelled = false;
    void window.electronAPI.model.capabilities(model).then((caps) => {
      if (!cancelled) setSupportsVision(typeof caps.supportsVision === 'boolean' ? caps.supportsVision : null);
    }).catch(() => { /* Unknown capability is not a positive vision claim. */ });
    return () => { cancelled = true; };
  }, [model, hasImage]);

  useEffect(() => {
    onVisionChange?.(supportsVision);
  }, [supportsVision, onVisionChange]);

  useEffect(() => {
    setOpen(false);
  }, [sessionId, config?.provider, config?.baseUrl]);

  useEffect(() => {
    if (!openSignal) return;
    setVisionOnly(false);
    setOpen(true);
  }, [openSignal]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(false);
    setModels([]);
    void (async () => {
      try {
        const api = window.electronAPI;
        if (!config || !api?.config?.listModels) throw new Error('No model catalogue');
        let items = await api.config.listModels({ provider: config.provider, baseUrl: config.baseUrl, apiKey: config.apiKey });
        // The discovery bridge lists installed local models. Cloud providers
        // use the same curated presets as Settings; there is no second catalogue.
        if (items.length === 0 && config.provider !== 'ollama' && config.provider !== 'lmstudio') {
          const presets = await api.config.getPresets();
          items = presets[config.provider]?.models ?? [];
        }
        const withVision = await Promise.all(items.map(async (item) => ({
          ...item,
          vision: await api.model.capabilities(item.id).then((caps) => caps.supportsVision).catch(() => false),
        })));
        if (!cancelled) setModels(withVision);
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, config?.provider, config?.baseUrl, config?.apiKey]);

  const choose = async (nextModel: string) => {
    setSwitching(true);
    setError(false);
    try {
      if (!await window.electronAPI?.model?.switch(nextModel)) throw new Error('Model switch refused');
      // The default and the active session are distinct backend settings.
      const state = useAppStore.getState();
      if (state.appConfig) state.setAppConfig({ ...state.appConfig, model: nextModel });
      if (sessionId) {
        if (!await window.electronAPI.session.updateSettings(sessionId, { model: nextModel })) throw new Error('Session update refused');
        state.updateSession(sessionId, { model: nextModel });
      }
      setOpen(false);
      triggerRef.current?.focus();
    } catch {
      setError(true);
    } finally {
      setSwitching(false);
    }
  };

  const blockedImage = hasImage && supportsVision !== true;
  return (
    <div className="relative min-w-0" ref={rootRef} data-testid="model-chip-container">
      {blockedImage ? (
        <div role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground" data-testid="model-vision-notice">
          <p>{t(supportsVision === false ? 'composer.noVision' : 'composer.visionUnknown')}</p>
          <button type="button" disabled={disabled || switching} className="mt-1 text-accent underline" onClick={() => { setVisionOnly(true); setOpen(true); }}>
            {t('composer.chooseVision')}
          </button>
        </div>
      ) : null}
      <button ref={triggerRef} type="button" data-testid="model-chip" disabled={disabled || switching} aria-haspopup="dialog" aria-expanded={open}
        aria-label={t('composer.modelLabel', { model: model || t('chat.noModel') })}
        onClick={() => { setVisionOnly(false); setOpen((value) => !value); }}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-surface-hover disabled:opacity-50">
        <Cpu size={14} aria-hidden="true" />
        <span className="max-w-52 truncate">{model || t('chat.noModel')}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open ? (
        <div role="dialog" aria-label={t('composer.chooseModel')} className="absolute bottom-full left-0 z-50 mb-2 max-h-72 w-64 max-w-[80vw] overflow-y-auto rounded-lg border border-border bg-surface p-1 shadow-xl" data-testid="model-chip-menu">
          <label className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={visionOnly} onChange={(event) => setVisionOnly(event.target.checked)} />
            {t('composer.visionOnly')}
          </label>
          {loading ? <p role="status" className="p-2 text-xs">{t('composer.loadingModels')}</p> : null}
          {!loading && !error && models.filter((item) => !visionOnly || item.vision).length === 0 ? <p className="p-2 text-xs">{t('composer.noModels')}</p> : null}
          {models.filter((item) => !visionOnly || item.vision).map((item) => (
            <button key={item.id} type="button" disabled={switching || disabled} aria-pressed={model === item.id} onClick={() => void choose(item.id)}
              className="block w-full rounded px-3 py-2 text-left text-xs text-foreground hover:bg-surface-hover disabled:opacity-50">
              {item.name}
            </button>
          ))}
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-1 text-xs text-error">{t('composer.modelFailed')}</p> : null}
    </div>
  );
}
