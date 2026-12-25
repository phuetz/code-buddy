/**
 * Cowork E7 (reprise 7) — modèle des consignes fabriquées par App Studio : identité neutre, langue des
 * consignes, reconnaissance des textes enregistrés par les versions précédentes.
 */
import { describe, expect, it } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { actionHeader, describeChatAction, describeUserText, type ChatAction } from '../src/renderer/components/studio/chat-actions';
import { consoleFixRequest, implementPlanRequest, planContinuePrompt, verifyPrompt } from '../src/renderer/components/studio/action-prompts';
import { buildIterationPrompt } from '../src/renderer/components/studio/iteration-prompt';
import { buildAiGenerationPrompt } from '../src/renderer/components/studio/studio-ai-generation';
import { isAppStudioPlanSession } from '../src/renderer/components/studio/dev-plan';
import { elementLabel } from '../src/renderer/components/studio/request-context';
import { promptLang } from '../src/renderer/components/studio/prompt-lang';
import { FRENCH_FUNCTION_WORDS, FRENCH_MARKS } from './helpers/one-language';

const ACTIONS: ChatAction[] = [
  { key: 'verifyWebTest' },
  { key: 'planContinue' },
  { key: 'implementPlan' },
  { key: 'autoFix', attempt: 2 },
  { key: 'autoFix' },
  { key: 'fixRequested' },
  { key: 'consoleFix', source: 'browser' },
  { key: 'consoleFix', source: 'server' },
  { key: 'generation' },
];

const french = (text: string) => FRENCH_MARKS.test(text) || FRENCH_FUNCTION_WORDS.test(text);

describe('consignes fabriquées : en-tête neutre et langue', () => {
  it('chaque consigne porte son identité, reconnue dans toutes les langues', () => {
    const req = { template: 'react-ts', prompt: 'A notes app', targetDir: '/x', vars: {}, stack: 'react-vite' } as never;
    for (const lang of ['en', 'fr', 'zh'] as const) {
      const cases: Array<[string, ChatAction]> = [
        [verifyPrompt('http://127.0.0.1:5173/', lang), { key: 'verifyWebTest' }],
        [planContinuePrompt(lang), { key: 'planContinue' }],
        [buildIterationPrompt(implementPlanRequest(lang), { lang, action: { key: 'implementPlan' } }), { key: 'implementPlan' }],
        [buildIterationPrompt(consoleFixRequest('server', lang), { lang, action: { key: 'consoleFix', source: 'server' } }), { key: 'consoleFix', source: 'server' }],
        [buildAiGenerationPrompt(req, { lang }), { key: 'generation' }],
      ];
      for (const [text, action] of cases) {
        expect(text.startsWith(`${actionHeader(action)}\n`)).toBe(true);
        const view = describeUserText(text);
        expect(view.kind).toBe('action');
        if (view.kind === 'action') {
          expect(view.action).toEqual(action);
          expect(view.details).toBe(text);
          // Seule la génération affiche une demande : celle tapée par l'utilisateur.
          expect(view.request).toBe(action.key === 'generation' ? 'A notes app' : undefined);
        }
        if (lang !== 'fr') expect(french(text), `${lang} ${action.key}`).toBe(false);
        if (lang === 'zh') expect(text).toContain('Simplified Chinese (简体中文)');
      }
    }
  });

  it('enveloppes build / discuss : la bulle montre la demande tapée, telle quelle', () => {
    expect(describeUserText(buildIterationPrompt('Rends-le bleu', { lang: 'en' }))).toEqual({ kind: 'request', mode: 'build', request: 'Rends-le bleu' });
    expect(describeUserText(buildIterationPrompt('Dark mode?', { mode: 'discuss', lang: 'fr' }))).toEqual({ kind: 'request', mode: 'discuss', request: 'Dark mode?' });
    expect(describeUserText('free text')).toEqual({ kind: 'plain', text: 'free text' });
  });

  it('une session générée en anglais reste une session de plan App Studio', () => {
    const req = { template: 'react-ts', prompt: 'A notes app', targetDir: '/x', vars: {}, stack: 'static' } as never;
    for (const lang of ['en', 'fr', 'zh'] as const) {
      expect(isAppStudioPlanSession([{ role: 'user', content: [{ type: 'text', text: buildAiGenerationPrompt(req, { lang }) }] }])).toBe(true);
    }
  });

  it('libellés d’action : présents en en, fr et zh, recalculés à la bascule', async () => {
    for (const lang of ['en', 'fr', 'zh']) {
      await i18n.changeLanguage(lang);
      const t = i18n.getFixedT(lang);
      for (const action of ACTIONS) {
        const label = describeChatAction(action, t);
        expect(label, `${lang} ${action.key}`).not.toMatch(/studioChat\.action/);
        if (lang === 'en') expect(french(label)).toBe(false);
      }
    }
    await i18n.changeLanguage('en');
  });

  it('langue des consignes : celle de l’interface, anglais à défaut ; guillemets de la langue', () => {
    expect(promptLang('fr-FR')).toBe('fr');
    expect(promptLang('zh-CN')).toBe('zh');
    expect(promptLang('de')).toBe('en');
    expect(promptLang(undefined)).toBe('en');
    expect(elementLabel({ tag: 'button', text: 'Add' }, 'en')).toBe('<button> “Add”');
    expect(elementLabel({ tag: 'button', text: 'Ajouter' }, 'fr')).toBe('<button> « Ajouter »');
  });
});
