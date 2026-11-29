/// <reference types="vite/client" />

/** Révision git courte injectée par vite.config.ts (vide hors dépôt). */
declare const __COWORK_BUILD_COMMIT__: string | undefined;

declare module '*.png' {
  const src: string;
  export default src;
}

declare module '*.jpg' {
  const src: string;
  export default src;
}

declare module '*.svg' {
  const src: string;
  export default src;
}
