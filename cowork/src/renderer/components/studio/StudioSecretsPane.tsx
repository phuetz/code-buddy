import { KeyRound, Trash2 } from 'lucide-react';
import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

interface SecretEntry {
  key: string;
  length: number;
}

type Result<T> = { ok: true; data: T } | { ok: false; error: string; code?: string; min?: number };

/** Ce que l'écran retient d'un refus : le cas (`code`), les paramètres, et le message technique brut. */
interface SecretsProblem {
  code?: string;
  name: string;
  min?: number;
  raw: string;
}

export interface StudioSecretsPaneProps {
  cwd?: string;
  /** Prévenu quand la liste des NOMS change (le chat les rappelle au modèle). */
  onChange?: (names: string[]) => void;
}

/**
 * Secrets du projet (bolt.new : onglet Secrets). Saisis ici, rangés par le
 * processus principal HORS du projet, injectés seulement dans le serveur de
 * dev et le build. Cette vue ne reçoit jamais une valeur : seulement les noms
 * et une longueur ; le champ de saisie est vidé dès l'enregistrement.
 */
export function StudioSecretsPane({ cwd, onChange }: StudioSecretsPaneProps) {
  const { t } = useTranslation();
  const api = window.electronAPI?.studio?.secrets;
  const [entries, setEntries] = useState<SecretEntry[]>([]);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  // Cas retenus, jamais des phrases déjà traduites : elles sont calculées au rendu et suivent la langue.
  const [problem, setProblem] = useState<SecretsProblem | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);

  const apply = useCallback(
    (res: Result<SecretEntry[]> | null | undefined, name = '') => {
      if (!res) return;
      if (res.ok) {
        setEntries(res.data);
        setProblem(null);
        onChange?.(res.data.map((e) => e.key));
      } else setProblem({ code: res.code, name, min: res.min, raw: res.error });
    },
    [onChange],
  );

  useEffect(() => {
    if (!cwd || !api) return;
    void api.list(cwd).then(apply).catch(() => undefined);
  }, [cwd, api, apply]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!cwd || !api) return;
    const name = key.trim();
    const res = await api.set(cwd, name, value).catch((e: unknown) => ({ ok: false as const, error: String(e) }));
    setValue('');
    apply(res, name);
    if (res.ok) {
      setKey('');
      setSavedName(name);
    }
  };

  const problemMessage = (p: SecretsProblem): string => {
    switch (p.code) {
      case 'invalid-name':
        return t('studio.secrets.errors.invalidName', 'Invalid variable name: use letters, digits and underscores only.');
      case 'empty-value':
        return t('studio.secrets.errors.emptyValue', { name: p.name, defaultValue: 'The value of {{name}} is empty.' });
      case 'value-refused':
        return t('studio.secrets.errors.valueRefused', { name: p.name, defaultValue: 'The value of {{name}} is refused (too long, or it contains a line break).' });
      case 'value-too-short':
        return t('studio.secrets.errors.valueTooShort', { name: p.name, min: p.min ?? 4, defaultValue: 'The value of {{name}} is too short ({{min}} characters at least).' });
      case 'too-many':
        return t('studio.secrets.errors.tooMany', 'Too many secrets for this project.');
      default:
        return t('studio.secrets.errors.generic', 'The secret could not be saved. See the technical details.');
    }
  };

  if (!api) return <div className="p-4 text-xs text-muted-foreground">{t('studio.secrets.unavailable', 'Secrets unavailable.')}</div>;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4 text-xs" data-testid="studio-secrets">
      <div className="flex items-start gap-2 text-muted-foreground">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p>
          <Trans
            i18nKey="studio.secrets.intro"
            defaults="API keys and project tokens. Stored outside the project folder: never sent to the model (only the name is given to it), never logged, absent from versions and from the export. The dev server receives them as environment variables (<code>VITE_</code> prefix for the browser — such a variable becomes public once the site is built, so the site export is then refused)."
            components={{ code: <code /> }}
          />
        </p>
      </div>
      <form onSubmit={(e) => void submit(e)} className="flex flex-wrap items-center gap-2">
        <input
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder="VITE_API_KEY"
          aria-label={t('studio.secrets.keyLabel', 'Secret name')}
          data-testid="studio-secret-key"
          className="w-48 rounded-md border border-border bg-background px-2 py-1 font-mono"
        />
        <input
          type="password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t('studio.secrets.valuePlaceholder', 'value')}
          aria-label={t('studio.secrets.valueLabel', 'Secret value')}
          autoComplete="off"
          data-testid="studio-secret-value"
          className="w-64 rounded-md border border-border bg-background px-2 py-1 font-mono"
        />
        <button
          type="submit"
          disabled={!key.trim() || !value}
          data-testid="studio-secret-save"
          className="rounded-md bg-primary px-3 py-1 text-primary-foreground disabled:opacity-50"
        >
          {t('studio.secrets.save', 'Save')}
        </button>
      </form>
      {problem ? (
        <div className="text-destructive" data-testid="studio-secrets-error">
          {problemMessage(problem)}
          {problem.raw ? (
            <details className="mt-1 text-muted-foreground" data-testid="studio-secrets-technical">
              <summary className="cursor-pointer">{t('studio.secrets.technicalDetails', 'Technical details')}</summary>
              <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px]">{problem.raw}</pre>
            </details>
          ) : null}
        </div>
      ) : null}
      {savedName !== null ? (
        <div className="text-muted-foreground">
          {t('studio.secrets.saved', { name: savedName, defaultValue: '{{name}} saved — restart the preview so it picks it up.' })}
        </div>
      ) : null}
      {entries.length === 0 ? (
        <div className="text-muted-foreground">{t('studio.secrets.empty', 'No secrets for this project.')}</div>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border" data-testid="studio-secret-list">
          {entries.map((entry) => (
            <li key={entry.key} className="flex items-center gap-2 px-3 py-1.5">
              <span className="font-mono text-foreground">{entry.key}</span>
              <span className="font-mono text-muted-foreground">{'•'.repeat(Math.min(12, Math.max(4, entry.length)))}</span>
              <button
                type="button"
                onClick={() => cwd && void api.remove(cwd, entry.key).then((res) => apply(res, entry.key))}
                className="ml-auto rounded p-1 text-muted-foreground hover:text-destructive"
                title={t('studio.secrets.remove', { key: entry.key, defaultValue: 'Delete {{key}}' })}
                aria-label={t('studio.secrets.remove', { key: entry.key, defaultValue: 'Delete {{key}}' })}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
