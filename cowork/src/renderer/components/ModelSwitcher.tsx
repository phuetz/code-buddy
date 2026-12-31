/**
 * ModelSwitcher — Dropdown for quick model selection in the chat header.
 *
 * It offers the models of the provider of the session, never those of another
 * one: a model the provider does not serve would only fail on the next turn.
 */
import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Cpu } from 'lucide-react';
import { API_PROVIDER_PRESETS, type SharedProviderType } from '../../shared/api-model-presets';

interface ModelSwitcherProps {
  currentModel: string;
  onModelChange: (model: string) => void;
  /** Connection of the session: its models are the ones offered. */
  provider: SharedProviderType;
  baseUrl?: string;
  apiKey?: string;
}

export const ModelSwitcher: React.FC<ModelSwitcherProps> = ({ currentModel, onModelChange, provider, baseUrl, apiKey }) => {
  const [open, setOpen] = useState(false);
  const [listed, setListed] = useState<Array<{ id: string; name: string }>>([]);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  useEffect(() => {
    setListed([]);
    if (!open) return;
    let cancelled = false;
    // The menu is already open with the known list: this only completes it.
    void window.electronAPI?.config?.listModels?.({ provider, baseUrl, apiKey })
      .then((models) => { if (!cancelled) setListed(models); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [open, provider, baseUrl, apiKey]);

  const local = provider === 'ollama' || provider === 'lmstudio';
  // A preset names models a local server may not have installed.
  const known = listed.length > 0 ? listed : local ? [] : API_PROVIDER_PRESETS[provider]?.models ?? [];
  const models = known.some((model) => model.id === currentModel)
    ? known
    : [{ id: currentModel, name: currentModel }, ...known];
  const displayName = currentModel.length > 25 ? currentModel.slice(0, 22) + '...' : currentModel;

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 px-2 py-1 rounded text-xs text-muted-foreground bg-surface hover:bg-surface-hover hover:text-secondary transition-colors"
        title={`Model: ${currentModel}`}
      >
        <Cpu size={12} />
        <span className="font-mono">{displayName}</span>
        <ChevronDown size={10} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="absolute top-full mt-1 left-0 w-64 bg-surface border border-border rounded-lg shadow-xl z-50 overflow-hidden max-h-80 overflow-y-auto">
          {models.map((model) => (
            <button
              key={model.id}
              data-testid="model-switcher-choice"
              onClick={() => {
                onModelChange(model.id);
                setOpen(false);
              }}
              className={`w-full flex items-center justify-between px-3 py-2 text-left hover:bg-surface-hover transition-colors ${
                model.id === currentModel ? 'bg-zinc-700/50' : ''
              }`}
            >
              <div>
                <div className="text-xs font-medium text-secondary">{model.name}</div>
                <div className="text-xs text-muted-foreground">{API_PROVIDER_PRESETS[provider]?.name ?? provider}</div>
              </div>
              {model.id === currentModel && (
                <span className="text-xs text-green-400">{'\u2713'}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
