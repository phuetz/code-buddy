import { ImagePlus, Layers, LayoutGrid, Palette, Send, Sparkles, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { isSubmitEnter } from '../../utils/submit-key.js';
import { useTranslation } from 'react-i18next';
import { suggestTemplate, type StudioTemplateId } from './utils/studio-intent.js';
import { categoryLabel, designSystemsByCategory, findDesignSystem, taglineOf } from './design-systems-catalog.js';
import { GENERATION_STACKS, stackCopy } from './generation-stacks.js';
import { DesignSystemGallery } from './DesignSystemGallery.js';
import { PromptEnhancer } from './PromptEnhancer.js';
import { enhancePrompt } from './prompt-enhance-model.js';

export interface TemplateCard {
  id: StudioTemplateId;
  label: string;
  description: string;
}

export interface StudioScaffoldRequest {
  template: StudioTemplateId;
  prompt: string;
  targetDir: string;
  vars: Record<string, string>;
  designSystem?: string;
  stack?: string;
  assetIds?: string[];
  materializedAssets?: Array<{ id: string; name: string; relativePath: string; kind: 'image' | 'video' | 'audio'; contentTier: 'safe' | 'sensual' | 'explicit' }>;
}

export interface StudioComposerProps {
  templates: TemplateCard[];
  onScaffold: (request: StudioScaffoldRequest) => void;
  onGenerateWithAI?: (request: StudioScaffoldRequest) => void;
  onPrompt: (text: string) => void;
  busy?: boolean;
  workingDir?: string;
  /** External seed for the prompt (e.g. picking a template vignette). */
  seedPrompt?: string;
}

/** Clé de traduction + texte anglais par défaut de chaque puce de suggestion. */
const SUGGESTIONS: ReadonlyArray<{ key: string; text: string }> = [
  { key: 'studio.composer.suggestion.todo', text: 'a React todo app' },
  { key: 'studio.composer.suggestion.api', text: 'an Express CRUD API' },
  { key: 'studio.composer.suggestion.landing', text: 'a landing page' },
  { key: 'studio.composer.suggestion.mobile', text: 'an Expo mobile app' },
];

/** Nom affiché d'une variable de gabarit (l'identifiant reste la clé de `vars`). */
const VAR_LABELS: Record<string, string> = {
  projectName: 'projectName',
  binName: 'binName',
  description: 'description',
};

const VARS_BY_TEMPLATE: Record<StudioTemplateId, string[]> = {
  'react-tailwind': ['projectName', 'description'],
  'react-ts': ['projectName', 'description'],
  'express-api': ['projectName', 'description'],
  'node-cli': ['projectName', 'binName', 'description'],
  'expo-rn': ['projectName', 'description'],
};

function slugify(value: string, fallback = 'app-studio-project'): string {
  const slug = value
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || fallback;
}

function dirname(path: string): string {
  const normalized = path.replace(/\/+$/g, '');
  const index = normalized.lastIndexOf('/');
  return index > 0 ? normalized.slice(0, index) : normalized;
}

function isAbsoluteDestination(value: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(value.trim());
}

function joinPath(base: string, child: string): string {
  const cleanBase = base.trim().replace(/\/+$/g, '');
  return cleanBase ? `${cleanBase}/${child}` : child;
}

export function StudioComposer({ templates, onScaffold, onGenerateWithAI, onPrompt, busy = false, workingDir = '', seedPrompt }: StudioComposerProps) {
  const { t } = useTranslation();
  const [prompt, setPrompt] = useState('');
  const [template, setTemplate] = useState<StudioTemplateId>('react-tailwind');
  const [projectName, setProjectName] = useState('app-studio-project');
  const [binName, setBinName] = useState('app-studio-project');
  const [description, setDescription] = useState('');
  const [targetDir, setTargetDir] = useState('app-studio-project');
  const [targetEdited, setTargetEdited] = useState(false);
  const [designSystem, setDesignSystem] = useState('');
  const [stack, setStack] = useState('static');
  const [showGallery, setShowGallery] = useState(false);
  const [creativeAssets, setCreativeAssets] = useState<Array<{ id: string; name: string; url: string; source: string }>>([]);
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const selectedTemplate = useMemo(
    () => templates.find((item) => item.id === template) ?? templates[0],
    [template, templates],
  );
  const designGroups = useMemo(() => designSystemsByCategory(), []);
  const selectedDesign = designSystem ? findDesignSystem(designSystem) : undefined;
  const requiredVars = VARS_BY_TEMPLATE[template];
  // bolt.new's "enhance prompt": offered only when the enrichment would
  // actually change the description (terse prompt missing stack/style/features).
  const enhancement = useMemo(() => enhancePrompt(prompt, t), [prompt, t]);
  const showEnhancer = Boolean(prompt.trim()) && enhancement.enriched !== prompt.trim();

  useEffect(() => {
    if (templates.length === 0) return;
    if (!templates.some((item) => item.id === template)) {
      setTemplate(templates[0]?.id ?? 'react-tailwind');
    }
  }, [template, templates]);

  useEffect(() => {
    let active = true;
    void window.electronAPI?.creativeAssets?.list({ kind: 'image', contentTier: 'safe', limit: 24 })
      .then((result) => { if (active && result.ok) setCreativeAssets(result.assets); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (targetEdited) return;
    setTargetDir(joinPath(workingDir, projectName));
  }, [projectName, targetEdited, workingDir]);

  const updatePrompt = (nextPrompt: string) => {
    setPrompt(nextPrompt);
    onPrompt(nextPrompt);
    setDescription(nextPrompt);
    const nextName = slugify(nextPrompt);
    setProjectName(nextName);
    setBinName(nextName);
    const suggestion = suggestTemplate(nextPrompt);
    if (templates.some((item) => item.id === suggestion)) {
      setTemplate(suggestion);
    }
  };

  // Seed the prompt from outside (e.g. a template vignette click) — fills the
  // composer as if the user typed it, so they can review and hit Generate.
  useEffect(() => {
    if (seedPrompt && seedPrompt.trim()) updatePrompt(seedPrompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedPrompt]);

  const handleTargetChange = (value: string) => {
    setTargetEdited(true);
    setTargetDir(value);
    const folder = value.replace(/\/+$/g, '').split('/').pop();
    if (folder) {
      const nextName = slugify(folder);
      setProjectName(nextName);
      setBinName(nextName);
    }
  };

  const updateProjectName = (value: string) => {
    const nextName = slugify(value);
    setProjectName(nextName);
    setBinName((current) => current || nextName);
    if (!targetEdited) setTargetDir(joinPath(workingDir, nextName));
  };

  const vars = {
    projectName,
    ...(template === 'node-cli' ? { binName } : {}),
    description: description || prompt,
  };
  const missingVars = requiredVars.filter((key) => !vars[key as keyof typeof vars]?.trim());
  // A relative target resolves under the chosen workspace. Without one it
  // would land in the install folder (F15): the main process refuses it too.
  const trimmedTarget = targetDir.trim();
  const resolvedTarget = isAbsoluteDestination(trimmedTarget)
    ? trimmedTarget
    : (trimmedTarget && workingDir.trim() ? joinPath(workingDir, trimmedTarget) : '');
  const targetIsAbsolute = resolvedTarget !== '';
  const canGenerate = Boolean(prompt.trim() && targetIsAbsolute && missingVars.length === 0 && !busy);

  const handleGenerate = () => {
    const text = prompt.trim();
    if (!text || !canGenerate) return;
    onScaffold({
      template,
      prompt: text,
      targetDir: resolvedTarget,
      vars,
      ...(designSystem ? { designSystem } : {}),
      ...(stack ? { stack } : {}),
      ...(selectedAssetIds.length ? { assetIds: selectedAssetIds } : {}),
    });
  };

  // AI generation is lighter: it only needs a description + a destination folder
  // (the agent generates freely, no template variables required).
  const canGenerateAI = Boolean(prompt.trim() && targetIsAbsolute && !busy && onGenerateWithAI);

  const handleGenerateWithAI = () => {
    const text = prompt.trim();
    if (!text || !canGenerateAI || !onGenerateWithAI) return;
    onGenerateWithAI({
      template,
      prompt: text,
      targetDir: targetDir.trim(),
      vars,
      ...(designSystem ? { designSystem } : {}),
      ...(stack ? { stack } : {}),
      ...(selectedAssetIds.length ? { assetIds: selectedAssetIds } : {}),
    });
  };

  return (
    <section className="border-b border-border bg-surface p-3">
      <div className="flex flex-col gap-3">
        <div className="flex min-w-0 items-start gap-2 rounded-md border border-border bg-background px-3 py-2 focus-within:border-accent">
          <Wand2 className="mt-1.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <textarea
            value={prompt}
            onChange={(event) => updatePrompt(event.target.value)}
            onKeyDown={(event) => {
              // Même loi que l'accueil et le chat d'itération (E2).
              if (isSubmitEnter(event)) {
                event.preventDefault();
                handleGenerate();
              }
            }}
            disabled={busy}
            rows={4}
            placeholder={t(
              'studio.composerPlaceholder',
              'Describe the app to build — e.g. “a React todo app with filters, dark theme, and local persistence”.'
            )}
            aria-describedby="studio-composer-key-hint"
            className="min-h-[104px] min-w-0 flex-1 resize-y bg-transparent py-1 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
          />
        </div>
        <p id="studio-composer-key-hint" className="-mt-2 px-1 text-xs text-muted-foreground" data-testid="studio-composer-key-hint">
          {t('studioChat.keyHint', 'Enter to send · Shift+Enter for a new line')}
        </p>
        {showEnhancer ? (
          <PromptEnhancer
            suggestions={enhancement.suggestions}
            enriched={enhancement.enriched}
            onApply={updatePrompt}
            busy={busy}
          />
        ) : null}
        <div className="grid gap-2 md:grid-cols-[180px_minmax(0,1fr)_auto]">
          <select
            value={selectedTemplate?.id ?? template}
            onChange={(event) => setTemplate(event.target.value as StudioTemplateId)}
            disabled={busy || templates.length === 0}
            className="h-10 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('studio.composer.template', 'Template')}
          >
            {templates.map((item) => (
              <option key={item.id} value={item.id}>
                {t(`studio.composer.templates.${item.id}`, item.label)}
              </option>
            ))}
          </select>
          <input
            value={targetDir}
            onChange={(event) => handleTargetChange(event.target.value)}
            disabled={busy}
            placeholder={t('studio.composer.destinationFolder', 'Destination folder')}
            className="h-10 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('studio.composer.destinationFolder', 'Destination folder')}
            aria-invalid={targetDir.trim() !== '' && !targetIsAbsolute}
          />
          {targetDir.trim() && !targetIsAbsolute ? (
            <p role="alert" data-testid="studio-destination-hint" className="text-xs text-warning">
              {t('studio.composer.destinationNeedsWorkspace', 'Choose a workspace folder first: the destination must be a full path inside it.')}
            </p>
          ) : null}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleGenerate}
              disabled={!canGenerate}
              title={t('studio.composer.templateTitle', 'Generate from a template (fast, no AI)')}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-border bg-surface px-4 text-sm font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              {t('studio.composer.template', 'Template')}
            </button>
            {onGenerateWithAI ? (
              <button
                type="button"
                onClick={handleGenerateWithAI}
                disabled={!canGenerateAI}
                title={t(
                  'studio.composer.generateWithAITitle',
                  'The agent generates a custom, branded app by reading the chosen design system'
                )}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                {t('studio.composer.generateWithAI', 'Generate with AI')}
              </button>
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-2 rounded-md border border-border bg-background px-2" data-testid="stack-picker">
          <Layers className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <select
            value={stack}
            onChange={(event) => setStack(event.target.value)}
            disabled={busy}
            className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('studio.composer.stackLabel', 'App type (stack)')}
          >
            {GENERATION_STACKS.map((s) => {
              const copy = stackCopy(t, s);
              return (
                <option key={s.id} value={s.id}>
                  {copy.label} — {copy.description}
                </option>
              );
            })}
          </select>
        </div>
        {creativeAssets.length ? (
          <div className="rounded-md border border-border bg-background p-2" data-testid="studio-creative-assets">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium"><ImagePlus className="h-3.5 w-3.5" /> {t('studio.composer.assetsTitle', 'Approved visual assets')}</span>
              <span className="text-[10px] text-muted-foreground">{t('studio.composer.assetsCount', {
                n: selectedAssetIds.length,
                defaultValue: 'safe + approved · {{n}} selected',
              })}</span>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {creativeAssets.map((asset) => {
                const selected = selectedAssetIds.includes(asset.id);
                return <button key={asset.id} type="button" onClick={() => setSelectedAssetIds((current) => selected ? current.filter((id) => id !== asset.id) : [...current, asset.id])} className={`w-20 shrink-0 overflow-hidden rounded-md border text-left ${selected ? 'border-primary ring-2 ring-primary/20' : 'border-border'}`} aria-pressed={selected} title={`${asset.name} · ${asset.source}`}><img src={asset.url} alt="" className="h-14 w-full object-cover" /><span className="block truncate px-1.5 py-1 text-[9px]">{asset.name}</span></button>;
              })}
            </div>
          </div>
        ) : null}
        <div className="grid gap-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <div className="flex items-center gap-2 rounded-md border border-border bg-background px-2">
            <Palette className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <select
              value={designSystem}
              onChange={(event) => setDesignSystem(event.target.value)}
              disabled={busy}
              className="h-10 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={t('studio.composer.designStyle', 'Design style')}
            >
              <option value="">{t('studio.composer.styleNone', 'Style: none (neutral)')}</option>
              {designGroups.map((group) => (
                <optgroup key={group.category} label={categoryLabel(group.category, t)}>
                  {group.systems.map((system) => (
                    <option key={system.id} value={system.id}>
                      {system.name}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setShowGallery(true)}
              disabled={busy}
              title={t('studio.composer.browseTitle', 'Browse the 150 styles with preview')}
              className="shrink-0 rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={t('studio.composer.browseLabel', 'Browse the styles')}
            >
              <LayoutGrid className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {selectedDesign ? (
              <>
                {selectedDesign.colors && selectedDesign.colors.length > 0 ? (
                  <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                    {selectedDesign.colors.slice(0, 5).map((color, index) => (
                      <span
                        key={`${color}-${index}`}
                        className="h-4 w-4 rounded-sm border border-border"
                        style={{ backgroundColor: color }}
                      />
                    ))}
                  </span>
                ) : null}
                <span className="min-w-0 truncate" title={`${selectedDesign.name} — ${taglineOf(selectedDesign, t)}`}>
                  {selectedDesign.name} — {taglineOf(selectedDesign, t)}
                </span>
              </>
            ) : (
              t(
                'studio.composer.pickBrand',
                'Pick a brand style: the generated app inherits its colors, typography, and geometry.'
              )
            )}
          </div>
        </div>
        <div className="grid gap-2 md:grid-cols-3">
          <input
            value={projectName}
            onChange={(event) => updateProjectName(event.target.value)}
            disabled={busy}
            placeholder={t('studio.composer.var.projectName', VAR_LABELS.projectName)}
            className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
            aria-label={t('studio.composer.projectNameLabel', 'Project name')}
          />
          {template === 'node-cli' ? (
            <input
              value={binName}
              onChange={(event) => setBinName(slugify(event.target.value))}
              disabled={busy}
              placeholder={t('studio.composer.var.binName', VAR_LABELS.binName)}
              className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={t('studio.composer.binNameLabel', 'Binary name')}
            />
          ) : null}
          <input
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            disabled={busy}
            placeholder={t('studio.composer.var.description', VAR_LABELS.description)}
            className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50 md:col-span-1"
            aria-label={t('studio.composer.descriptionLabel', 'Description')}
          />
        </div>
        {missingVars.length > 0 ? (
          <p className="text-xs text-destructive">
            {t('studio.composer.missingVars', {
              vars: missingVars.map((key) => t(`studio.composer.var.${key}`, VAR_LABELS[key] ?? key)).join(', '),
              defaultValue: 'Missing required variables: {{vars}}',
            })}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {SUGGESTIONS.map((suggestion) => (
            <button
              key={suggestion.key}
              type="button"
              onClick={() => updatePrompt(t(suggestion.key, suggestion.text))}
              disabled={busy}
              className="rounded-full border border-border px-3 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t(suggestion.key, suggestion.text)}
            </button>
          ))}
          {targetDir ? (
            <span className="text-xs text-muted-foreground">
              {t('studio.composer.plannedRoot', { dir: dirname(targetDir), defaultValue: 'Planned root: {{dir}}' })}
            </span>
          ) : null}
        </div>
      </div>
      <DesignSystemGallery
        open={showGallery}
        selectedId={designSystem}
        onSelect={setDesignSystem}
        onClose={() => setShowGallery(false)}
      />
    </section>
  );
}
