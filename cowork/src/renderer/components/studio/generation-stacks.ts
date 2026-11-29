import type { TFunction } from 'i18next';
import { bodyLang, type PromptLang } from './prompt-lang.js';

/** Texte d'une consigne au modèle, dans les deux langues complètes (le chinois reprend l'anglais). */
export interface PromptCopy {
  fr: string;
  en: string;
}

export interface GenerationStack {
  id: string;
  label: string;
  description: string;
  planStack: string;
  /** Consigne de pile envoyée au modèle (sans puce : la liste de l'invite l'ajoute). */
  guidance: PromptCopy;
  previewNote: PromptCopy;
  runnable: boolean;
}

export const GENERATION_STACKS: GenerationStack[] = [
  {
    id: 'static',
    label: 'Static web',
    description: 'Pure HTML/CSS/JS, with an index.html you can open directly and no build required.',
    planStack: 'HTML/CSS/JS',
    guidance: {
      fr: 'Stack : génère une application HTML/CSS/JS pur avec index.html, styles intégrés ou fichier CSS simple, script JS autonome, sans dépendance, sans package.json et ouvrable directement dans un navigateur.',
      en: 'Stack: generate a pure HTML/CSS/JS app with index.html, inline styles or a simple CSS file, a standalone JS script, no dependency, no package.json, and openable directly in a browser.',
    },
    previewNote: {
      fr: 'aperçu disponible par un http.server local exposé sur la boucle locale.',
      en: 'Preview available via a local http.server exposed on loopback.',
    },
    runnable: true,
  },
  {
    id: 'react-vite',
    label: 'React + Vite',
    description: 'React/TypeScript SPA with Vite, package.json, and an npm run dev command.',
    planStack: 'React + Vite',
    guidance: {
      fr: 'Stack : génère une SPA React/TypeScript avec Vite, incluant package.json, index.html, src/main.tsx, src/App.tsx et les styles nécessaires, lançable avec npm run dev.',
      en: 'Stack: generate a React/TypeScript SPA with Vite, including package.json, index.html, src/main.tsx, src/App.tsx and the needed styles, runnable with npm run dev.',
    },
    previewNote: {
      fr: 'aperçu disponible par le serveur de dev Vite.',
      en: 'Preview available via the Vite dev server.',
    },
    runnable: true,
  },
  {
    id: 'vue-vite',
    label: 'Vue + Vite',
    description: 'Vue 3/TypeScript SPA with Vite, package.json, and an npm run dev command.',
    planStack: 'Vue + Vite',
    guidance: {
      fr: 'Stack : génère une SPA Vue 3/TypeScript avec Vite, incluant package.json, index.html, src/main.ts, src/App.vue et les styles nécessaires, lançable avec npm run dev.',
      en: 'Stack: generate a Vue 3/TypeScript SPA with Vite, including package.json, index.html, src/main.ts, src/App.vue and the needed styles, runnable with npm run dev.',
    },
    previewNote: {
      fr: 'aperçu disponible par le serveur de dev Vite.',
      en: 'Preview available via the Vite dev server.',
    },
    runnable: true,
  },
  {
    id: 'pwa',
    label: 'PWA mobile',
    description:
      'Installable mobile web app with manifest, service worker, icons, and offline support.',
    planStack: 'PWA (HTML/CSS/JS)',
    guidance: {
      fr: 'Stack : génère une PWA mobile en HTML/CSS/JS avec index.html, manifest.webmanifest, service worker enregistré, icônes référencées, meta viewport et stratégie hors-ligne honnête pour les assets locaux.',
      en: 'Stack: generate a mobile PWA in HTML/CSS/JS with index.html, manifest.webmanifest, a registered service worker, referenced icons, a viewport meta tag and an honest offline strategy for local assets.',
    },
    previewNote: {
      fr: "aperçu web disponible ; l'application s'installe depuis le navigateur du mobile.",
      en: 'Web preview available; the app installs from the mobile browser.',
    },
    runnable: true,
  },
  {
    id: 'expo',
    label: 'Mobile (React Native / Expo)',
    description: 'Native mobile app via Expo/React Native with App.tsx and an Expo package.json.',
    planStack: 'React Native (Expo)',
    guidance: {
      fr: 'Stack : génère une application React Native/Expo avec App.tsx, package.json Expo, tsconfig si utile, composants compatibles mobile et sans supposer de preview navigateur Cowork.',
      en: 'Stack: generate a React Native/Expo app with App.tsx, an Expo package.json, a tsconfig if useful, mobile-compatible components, and without assuming a Cowork browser preview.',
    },
    previewNote: {
      fr: "pas d'aperçu dans Cowork ; lance-la avec `npx expo start` sur un appareil ou un émulateur.",
      en: 'No preview in Cowork; run it with `npx expo start` on a device or emulator.',
    },
    runnable: false,
  },
];

export function findStack(id: string | undefined): GenerationStack | undefined {
  return GENERATION_STACKS.find((stack) => stack.id === id) ?? GENERATION_STACKS[0];
}

/** Consignes de pile envoyées au modèle, dans la langue de l'interface (le chinois reprend l'anglais). */
export function stackPromptCopy(stack: GenerationStack, lang: PromptLang): { guidance: string; previewNote: string } {
  const body = bodyLang(lang);
  return { guidance: stack.guidance[body], previewNote: stack.previewNote[body] };
}

/**
 * Libellés d'interface d'une pile (liste déroulante du compositeur), dans la langue active.
 * `guidance` et `previewNote` ne passent pas par là : ce sont des consignes envoyées au modèle,
 * dans la langue de l'interface au moment de l'envoi (`stackPromptCopy`). `planStack` est un
 * identifiant technique du plan, jamais traduit.
 */
export function stackCopy(t: TFunction, stack: GenerationStack): { label: string; description: string } {
  return {
    label: t(`studio.stacks.${stack.id}.label`, stack.label),
    description: t(`studio.stacks.${stack.id}.description`, stack.description),
  };
}
