/**
 * Builds the seeded prompt for App Studio's "Générer avec IA" mode.
 *
 * Instead of a static template scaffold, AI generation starts a project-scoped
 * agent session (cwd = target dir) with this prompt: the agent reads the chosen
 * design system's guidance via the `design_system` tool and writes a complete,
 * branded custom app with its file tools. The "avoid dangerous shell" guidance
 * keeps the turn away from hard-blocked commands (rm/chmod/curl/sh -c…) that
 * would otherwise stall a headless turn.
 *
 * Langue : celle de l'interface (français ou anglais complets ; le chinois reprend l'anglais avec une
 * consigne de réponse en chinois — voir prompt-lang.ts). La première ligne est l'en-tête neutre
 * `[App Studio · generation]` ; la demande de l'utilisateur vient en dernier, après
 * `[App Studio · request]` : la bulle du chat affiche le libellé traduit et cette demande, jamais
 * les consignes (repliées dans les détails).
 */

import type { StudioScaffoldRequest } from './StudioComposer.js';
import { findDesignSystem } from './design-systems-catalog.js';
import { findStack, stackPromptCopy } from './generation-stacks.js';
import { planPromptMarker } from './dev-plan.js';
import { describeStarter } from './starter-templates.js';
import { actionHeader, REQUEST_SENTINEL } from './chat-actions.js';
import { bodyLang, replyLanguageLine, type PromptLang } from './prompt-lang.js';

const DESIGN_GUIDE = {
  fr: `CONTRAT DE DESIGN — exécute chaque règle :
- Direction et palette : définis une palette tirée du sujet (ou du système de design explicitement choisi), avec 3 à 5 couleurs sémantiques en variables CSS ; aucun choix générique par défaut.
- Typographie : choisis deux familles de polices distinctes et donne un seul rôle à chacune — display/titres pour la première, corps/interface pour la seconde. Déclare les fallbacks. Inter par défaut est interdit.
- Hiérarchie typographique : rends display, h1, h2, corps et légende visiblement distincts par taille, graisse, interlignage et espacement ; la page doit rester lisible au premier balayage.
- Contraste vérifié : respecte WCAG AA (4.5:1 pour le texte courant, 3:1 pour grand texte et composants) et vérifie les états normal, hover, focus et disabled.
- Livre les thèmes clair ET sombre, cohérents et complets, avec préférence système et bascule utilisable ; ne simule pas le sombre par un filtre d'inversion.
- Interdits nommés : aucun dégradé violet sur fond blanc, ne pas tout centrer, pas de coins arrondis sur tous les éléments, aucun emoji comme puce ou icône. Utilise alignements, bordures, rayons et SVG avec intention.`,
  en: `DESIGN CONTRACT — apply every rule:
- Direction and palette: define a palette drawn from the subject (or from the explicitly chosen design system), with 3 to 5 semantic colors as CSS variables; no generic default choice.
- Typography: pick two distinct font families and give each a single role — display/headings for the first, body/interface for the second. Declare the fallbacks. Inter by default is forbidden.
- Type hierarchy: make display, h1, h2, body and caption visibly distinct by size, weight, line height and spacing; the page must stay readable at first glance.
- Checked contrast: meet WCAG AA (4.5:1 for body text, 3:1 for large text and components) and check the normal, hover, focus and disabled states.
- Ship light AND dark themes, consistent and complete, with system preference and a usable toggle; do not fake dark mode with an inversion filter.
- Named bans: no purple gradient on a white background, do not center everything, no rounded corners on every element, no emoji as bullets or icons. Use alignment, borders, radii and SVG with intent.`,
} as const;

const COMPONENT_CATALOG_GUIDE = {
  fr: `CATALOGUE DE COMPOSANTS (optionnel, réseau seulement) :
- Pour un composant React/Tailwind important, tu peux consulter le catalogue public https://21st.dev/community/components avec \`web_search\` (charge-le via \`tool_search("web_search")\` s'il est absent), puis adapter l'idée et le code aux jetons locaux.
- Ne bloque jamais la génération sur 21st.dev, n'exige ni compte, ni clé, ni CLI, et n'ajoute aucune dépendance uniquement pour consulter le catalogue. Si le réseau, la recherche ou le composant est indisponible, continue immédiatement avec les primitives locales.`,
  en: `COMPONENT CATALOG (optional, network only):
- For an important React/Tailwind component, you may consult the public catalog https://21st.dev/community/components with \`web_search\` (load it via \`tool_search("web_search")\` if it is missing), then adapt the idea and the code to the local tokens.
- Never block the generation on 21st.dev, never require an account, a key or a CLI, and add no dependency just to consult the catalog. If the network, the search or the component is unavailable, continue immediately with the local primitives.`,
} as const;

/**
 * Code contract for npm stacks (React/Vue + Vite), after bolt.diy's system
 * prompt: full files, no placeholders, every import resolvable, deps declared.
 * These are exactly the failures that break a Vite preview.
 */
const CODE_RULES = {
  fr: `RÈGLES DE CODE (le build échoue sinon) :
- Écris chaque fichier en ENTIER, à chaque écriture : jamais de « // ... reste du code », jamais de code factice ou de TODO à la place d'une fonctionnalité demandée.
- Chaque import doit pointer vers un fichier que tu crées réellement (même chemin, même casse) ou vers un paquet déclaré dans package.json. Crée les composants importés AVANT de terminer.
- Paquet externe nécessaire (ex. graphique) : ajoute-le à "dependencies" de package.json avec une version majeure qui existe, sans retirer les dépendances existantes. N'utilise pas de paquet non déclaré.
- Vérifie la cohérence des exports : export default pour App, exports nommés importés avec les mêmes noms.
- Pas de module Node (fs, path, process) dans le code du navigateur ; pas d'appel réseau vers une API qui exige une clé : utilise des données locales.`,
  en: `CODE RULES (otherwise the build fails):
- Write every file ENTIRELY, at every write: never “// ... rest of the code”, never placeholder code or a TODO instead of a requested feature.
- Every import must point to a file you actually create (same path, same case) or to a package declared in package.json. Create the imported components BEFORE finishing.
- External package needed (e.g. charts): add it to "dependencies" in package.json with a major version that exists, without removing existing dependencies. Do not use an undeclared package.
- Check that exports are consistent: export default for App, named exports imported with the same names.
- No Node module (fs, path, process) in browser code; no network call to an API that requires a key: use local data.`,
} as const;

/** Contrats de design et de code, dans la langue des consignes (exportés pour les tests et la documentation). */
export const APP_STUDIO_DESIGN_GUIDE = DESIGN_GUIDE;
export const APP_STUDIO_CODE_RULES = CODE_RULES;
export const APP_STUDIO_COMPONENT_CATALOG_GUIDE = COMPONENT_CATALOG_GUIDE;

const COPY = {
  fr: {
    lead: (stackLabel: string) =>
      `Génère une application complète et fonctionnelle (${stackLabel}) pour la demande de l'utilisateur, à la fin de ce message.`,
    scaffoldStarter: "Remplacer le src/App provisoire par la structure de l'app",
    scaffoldStatic: 'Créer la structure (index.html, style.css, app.js)',
    scaffoldProject: "Créer la structure du projet (package.json, index.html, point d'entrée)",
    jsonStrict: '(JSON strict) :',
    planTitle: "<nom court de l'app>",
    planStep: '<étape fonctionnelle>',
    planDetail: '<détail court>',
    planMatch: '<mot-clé de fichier>',
    planRules:
      "3 à 6 étapes fonctionnelles SPÉCIFIQUES à cette app (pas de générique) ; `match` = mots-clés de chemins de fichiers " +
      'qui marqueront l\'étape faite. N\'inclus PAS d\'étapes "run"/"verify" (ajoutées automatiquement). Après le bloc, construis l\'app.',
    designSystem: (name: string, id: string) =>
      `Applique fidèlement le système de design « ${name} ». AVANT d'écrire le CSS, appelle ` +
      `l'outil \`design_system\` avec action="get" et id="${id}" pour lire sa ` +
      `guidance (couleurs exactes, typographie, géométrie, ombres), puis respecte-la partout dans l'interface.`,
    assets: 'Assets créatifs sélectionnés (copies locales safe + approved, à utiliser dans l’application) :',
    assetSep: ' : ',
    noAbsolutePath: "N'invente aucun chemin absolu et conserve ces fichiers dans le livrable final.",
    constraints: 'Contraintes STRICTES :',
    noShell: "- N'utilise PAS l'outil bash / shell / terminal. Zéro commande. Crée l'app UNIQUEMENT en écrivant des fichiers.",
    files:
      "- Utilise `create_file` pour créer chaque fichier (il crée le fichier s'il n'existe pas), puis `str_replace` / `write_file` pour éditer. Écris directement dans le dossier de travail courant.",
    images:
      "- IMAGES : si l'app gagne à être illustrée (héros, galerie, logo, fond), GÉNÈRE de vraies images avec l'outil " +
      '`image_generate` (charge-le via `tool_search("image_generate")` s\'il n\'est pas dans ta liste) : un prompt anglais ' +
      "détaillé par image, cohérent avec le design choisi. N'intègre jamais directement un chemin privé " +
      "`.codebuddy/media-generation/...` dans l'application publiée. Utilise en priorité les assets matérialisés listés ci-dessus. " +
      "Si le moteur ne fournit pas un asset déjà placé dans le dossier public adapté à la stack, continue sans lui " +
      "(dégradé propre, pas d'app cassée).",
    videos:
      "- VIDÉOS : si l'utilisateur demande de la vidéo OU si une vidéo d'ambiance sert vraiment le design (héros " +
      "plein écran d'une vitrine, démo produit), GÉNÈRE-la avec l'outil `video_generate` (charge-le via " +
      '`tool_search("video_generate")`) : un prompt anglais détaillé, UNE seule vidéo courte maximum (la génération ' +
      "prend ~1 min). N'intègre jamais un chemin privé `.codebuddy` au livrable : utilise uniquement un média " +
      'matérialisé dans le dossier public adapté à la stack. ' +
      "En cas d'échec, dégrade proprement (image ou fond CSS à la place).",
    preview: '- Preview : ',
    endNpm: "- Termine par un court résumé de ce que tu as créé (App Studio installe les dépendances et lance l'aperçu lui-même).",
    endStatic: "- Termine par un court résumé de ce que tu as créé et comment ouvrir l'app (ouvrir index.html).",
  },
  en: {
    lead: (stackLabel: string) =>
      `Generate a complete, working application (${stackLabel}) for the user's request, at the end of this message.`,
    scaffoldStarter: 'Replace the placeholder src/App with the app structure',
    scaffoldStatic: 'Create the structure (index.html, style.css, app.js)',
    scaffoldProject: 'Create the project structure (package.json, index.html, entry point)',
    jsonStrict: '(strict JSON):',
    planTitle: '<short app name>',
    planStep: '<functional step>',
    planDetail: '<short detail>',
    planMatch: '<file keyword>',
    planRules:
      '3 to 6 functional steps SPECIFIC to this app (nothing generic); `match` = file path keywords ' +
      'that will mark the step done. Do NOT include "run"/"verify" steps (added automatically). After the block, build the app.',
    designSystem: (name: string, id: string) =>
      `Apply the “${name}” design system faithfully. BEFORE writing the CSS, call ` +
      `the \`design_system\` tool with action="get" and id="${id}" to read its ` +
      `guidance (exact colors, typography, geometry, shadows), then follow it everywhere in the interface.`,
    assets: 'Selected creative assets (safe + approved local copies, to use in the app):',
    assetSep: ': ',
    noAbsolutePath: 'Do not invent any absolute path and keep these files in the final deliverable.',
    constraints: 'STRICT constraints:',
    noShell: '- Do NOT use the bash / shell / terminal tool. Zero commands. Create the app ONLY by writing files.',
    files:
      '- Use `create_file` to create each file (it creates the file if it does not exist), then `str_replace` / `write_file` to edit. Write directly in the current working directory.',
    images:
      '- IMAGES: if the app benefits from illustrations (hero, gallery, logo, background), GENERATE real images with the ' +
      '`image_generate` tool (load it via `tool_search("image_generate")` if it is not in your list): one detailed English ' +
      'prompt per image, consistent with the chosen design. Never embed a private ' +
      '`.codebuddy/media-generation/...` path directly in the published app. Prefer the materialized assets listed above. ' +
      'If the engine does not provide an asset already placed in the public folder suited to the stack, continue without it ' +
      '(clean fallback, no broken app).',
    videos:
      '- VIDEOS: if the user asks for video OR if a mood video truly serves the design (full-screen hero ' +
      'of a showcase, product demo), GENERATE it with the `video_generate` tool (load it via ' +
      '`tool_search("video_generate")`): one detailed English prompt, ONE short video at most (generation ' +
      'takes ~1 min). Never embed a private `.codebuddy` path in the deliverable: only use a media file ' +
      'materialized in the public folder suited to the stack. ' +
      'If it fails, degrade cleanly (image or CSS background instead).',
    preview: '- Preview: ',
    endNpm: '- End with a short summary of what you created (App Studio installs the dependencies and starts the preview itself).',
    endStatic: '- End with a short summary of what you created and how to open the app (open index.html).',
  },
} as const;

export interface AiGenerationPromptOptions {
  /** App Studio already wrote the stack's starter skeleton into the target dir. */
  starterSeeded?: boolean;
  /** Langue de l'interface (défaut : anglais, langue par défaut de l'application). */
  lang?: PromptLang;
}

export function buildAiGenerationPrompt(req: StudioScaffoldRequest, opts: AiGenerationPromptOptions = {}): string {
  const lang = opts.lang ?? 'en';
  const body = bodyLang(lang);
  const copy = COPY[body];
  const stack = findStack(req.stack)!;
  const stackCopy = stackPromptCopy(stack, lang);
  const starter = opts.starterSeeded ? describeStarter(stack.id, lang) : null;
  const scaffoldStep = starter
    ? copy.scaffoldStarter
    : stack.id === 'static' || stack.id === 'pwa'
      ? copy.scaffoldStatic
      : copy.scaffoldProject;
  const lines: string[] = [];
  lines.push(actionHeader({ key: 'generation' }));
  const reply = replyLanguageLine(lang);
  if (reply) lines.push(reply);
  lines.push(copy.lead(stack.label));
  lines.push('');

  // bolt.new's plan step, LLM edition: the agent opens with a machine-readable
  // plan block that App Studio renders as the "Plan de vol" card (parsed by
  // dev-plan.ts parsePlanBlock; hidden from the chat bubble).
  lines.push(`${planPromptMarker(lang)} ${copy.jsonStrict}`);
  lines.push('```plan');
  lines.push(
    '{"title":"' + copy.planTitle + '","stack":"' + stack.planStack + '","steps":[' +
      '{"id":"scaffold","title":"' + scaffoldStep + '"},' +
      '{"id":"<kebab-case>","title":"' + copy.planStep + '","detail":"' + copy.planDetail + '","match":["' + copy.planMatch + '"]}]}',
  );
  lines.push('```');
  lines.push(copy.planRules);
  lines.push('');

  if (req.designSystem) {
    const ds = findDesignSystem(req.designSystem);
    lines.push(copy.designSystem(ds?.name ?? req.designSystem, req.designSystem));
    lines.push('');
  }

  if (req.materializedAssets?.length) {
    lines.push(copy.assets);
    for (const asset of req.materializedAssets) {
      const reference = stack.id === 'react-vite' || stack.id === 'vue-vite'
        ? `/${asset.relativePath.replace(/^public\//, '')}`
        : stack.id === 'expo'
          ? `require('./${asset.relativePath}')`
          : asset.relativePath;
      lines.push(`- ${asset.name}${copy.assetSep}${reference}`);
    }
    lines.push(copy.noAbsolutePath);
    lines.push('');
  }

  if (starter) {
    lines.push(starter);
    lines.push('');
  }

  lines.push(copy.constraints);
  lines.push(copy.noShell);
  lines.push(copy.files);
  lines.push(copy.images);
  lines.push(copy.videos);
  lines.push(`- ${stackCopy.guidance}`);
  if (stack.id === 'react-vite' || stack.id === 'vue-vite') lines.push(CODE_RULES[body]);
  lines.push(`${copy.preview}${stackCopy.previewNote}`);
  lines.push(DESIGN_GUIDE[body]);
  if (stack.id === 'react-vite') lines.push(COMPONENT_CATALOG_GUIDE[body]);
  lines.push(stack.runnable && (stack.id === 'react-vite' || stack.id === 'vue-vite') ? copy.endNpm : copy.endStatic);

  // La demande de l'utilisateur, en dernier : la bulle du chat l'affiche telle quelle sous le libellé traduit.
  lines.push('');
  lines.push(REQUEST_SENTINEL);
  lines.push(req.prompt.trim());

  return lines.join('\n');
}
