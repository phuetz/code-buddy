/**
 * Deterministic prompt enhancer (bolt.new offers to enrich a terse prompt before
 * building). No LLM: detect what a description is missing (stack, styling,
 * concrete features) and propose short additions + an enriched prompt.
 */
import type { TFunction } from 'i18next';

export interface PromptEnhancement {
  suggestions: string[];
  enriched: string;
}

const STACK_RE = /\b(react|vue|next|svelte|angular|vite|html)\b/i;
const STYLE_RE = /\b(sombre|dark|thème|theme|couleur|color|responsive|design|moderne|épuré|epure|glass|néon|neon)\b/i;
const FEATURE_RE =
  /\b(todo|tâche|tache|liste|dashboard|graph|chart|form|formulaire|table|tableau|auth|login|calendrier|calendar|chat|carte|map|panier|cart|galerie|gallery|timer|blog)\b/i;

/** A description is vague when it's short or names no concrete feature. */
export function isVague(prompt: string): boolean {
  const words = prompt.trim().split(/\s+/).filter(Boolean);
  if (words.length < 6) return true;
  return !FEATURE_RE.test(prompt);
}

/**
 * `t` (optionnel) traduit les suggestions affichées ET les ajouts insérés dans la zone de saisie
 * de l'utilisateur ; sans `t`, textes anglais d'origine (tests, appels hors interface).
 */
export function enhancePrompt(prompt: string, t?: TFunction): PromptEnhancement {
  const tr = (key: string, fallback: string): string => (t ? t(key, fallback) : fallback);
  const base = prompt.trim();
  const suggestions: string[] = [];
  const additions: string[] = [];

  if (!base) {
    return {
      suggestions: [
        tr('studio.promptEnhancer.empty.concrete', 'Describe a concrete app (e.g. "a todo app")'),
        tr('studio.promptEnhancer.empty.style', 'Specify the style (e.g. dark theme, responsive)'),
        tr('studio.promptEnhancer.empty.features', 'Name the key features'),
      ],
      enriched: '',
    };
  }

  if (!STACK_RE.test(base)) {
    suggestions.push(tr('studio.promptEnhancer.suggestion.stack', 'Specify the stack (React + Vite)'));
    additions.push(tr('studio.promptEnhancer.addition.stack', 'in React + Vite'));
  }
  if (!STYLE_RE.test(base)) {
    suggestions.push(tr('studio.promptEnhancer.suggestion.style', 'Add a style (polished dark theme, responsive)'));
    additions.push(tr('studio.promptEnhancer.addition.style', 'with a polished dark theme and a responsive layout'));
  }
  if (!FEATURE_RE.test(base)) {
    suggestions.push(tr('studio.promptEnhancer.suggestion.features', 'Detail the main features'));
    additions.push(tr('studio.promptEnhancer.addition.features', 'with the main features clearly separated into components'));
  }
  if (suggestions.length === 0) {
    suggestions.push(tr('studio.promptEnhancer.suggestion.precise', 'The prompt is already precise — you can generate.'));
  }

  const enriched = additions.length > 0 ? `${base}, ${additions.join(', ')}.` : base;
  return { suggestions, enriched };
}
