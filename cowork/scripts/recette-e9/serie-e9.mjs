// Recette visuelle E9 (plan Cowork 2.4) — même série avant (base fba8122364) et après (tête E9).
// usage : node serie-e9.mjs <port-cdp> <display> <dossier-sortie> <avant|apres> <dossier-donnees-electron>
// Prérequis : une construction lancée par ../recette-e8/lancer.sh (Xvfb 1440×900, profil Electron ET HOME
// isolés), xdotool, python3 (serveur statique de l'aperçu). Aucun modèle n'est appelé : la conversation du
// projet est injectée dans le store du renderer (c'est écrit dans ses messages). Le projet de démonstration
// est écrit dans <dossier-donnees-electron>/default_working_dir, racine de confiance du Studio dans un
// profil neuf : arbre, aperçu, console, verrous, secrets et versions passent par les VRAIS ponts.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const require = createRequire(path.join(repo, 'cowork', 'package.json'));
const { chromium } = require('playwright-core');

const [port, display, outDir, pre, userData] = process.argv.slice(2);
const apres = pre === 'apres';
fs.mkdirSync(outDir, { recursive: true });
const mesures = { pre, etapes: {}, echecs: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Projet de démonstration (statique : index.html sans package.json) ──────────────────────────────
const projet = path.join(userData, 'default_working_dir', 'taches-e9');
fs.mkdirSync(path.join(projet, 'src'), { recursive: true });
fs.mkdirSync(path.join(projet, '.codebuddy'), { recursive: true });
fs.writeFileSync(path.join(projet, 'index.html'), `<!doctype html>
<html lang="fr">
  <head>
    <meta charset="utf-8" />
    <title>Mes tâches</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main class="carte">
      <h1>Mes tâches</h1>
      <p class="sous-titre">Trois choses à faire aujourd’hui.</p>
      <form id="formulaire">
        <input id="saisie" placeholder="Nouvelle tâche" />
        <button class="btn btn-primary" type="submit">Ajouter</button>
      </form>
      <ul id="liste">
        <li>Relire le plan E9</li>
        <li>Mesurer la largeur de l’aperçu</li>
        <li>Prendre les captures</li>
      </ul>
    </main>
    <script src="src/app.js"></script>
  </body>
</html>
`);
fs.writeFileSync(path.join(projet, 'style.css'), `body { margin: 0; font-family: system-ui, sans-serif; background: #f4efe6; color: #1a0e08; }
.carte { max-width: 560px; margin: 48px auto; background: #fff; border-radius: 14px; padding: 28px 32px; box-shadow: 0 8px 30px rgba(0,0,0,.08); }
h1 { margin: 0 0 4px; font-size: 28px; }
.sous-titre { margin: 0 0 20px; color: #5c574e; }
form { display: flex; gap: 8px; margin-bottom: 16px; }
input { flex: 1; padding: 10px 12px; border: 1px solid #d8d0c4; border-radius: 8px; font-size: 15px; }
.btn { border: 0; border-radius: 8px; padding: 10px 16px; font-size: 15px; cursor: pointer; }
.btn-primary { background: #a8461f; color: #fff; }
li { padding: 10px 0; border-bottom: 1px solid #eee5d8; }
`);
// Défaut volontaire : la liste enregistrée est absente au premier lancement → TypeError dans la console.
fs.writeFileSync(path.join(projet, 'src', 'app.js'), `const liste = document.getElementById('liste');
document.getElementById('formulaire').addEventListener('submit', (event) => {
  event.preventDefault();
  const saisie = document.getElementById('saisie');
  if (!saisie.value.trim()) return;
  const li = document.createElement('li');
  li.textContent = saisie.value.trim();
  liste.appendChild(li);
  saisie.value = '';
});
const enregistrees = JSON.parse(localStorage.getItem('taches-e9'));
enregistrees.map((texte) => liste.insertAdjacentHTML('beforeend', '<li>' + texte + '</li>'));
`);
fs.writeFileSync(path.join(projet, 'package-lock.json'), '{\n  "name": "taches-e9",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {}\n}\n');
// Verrou utilisateur posé sur style.css : il doit rester visible, cadenas compris.
fs.writeFileSync(path.join(projet, '.codebuddy', 'studio-locks.json'), '{\n  "locked": ["style.css"]\n}\n');
const appJsAvant = fs.readFileSync(path.join(projet, 'src', 'app.js'), 'utf8');

// ── Connexion à la fenêtre ──────────────────────────────────────────────────────────────────────────
let browser;
for (let i = 0; i < 60; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; } catch { await sleep(1000); } }
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  if (!page) await sleep(1000);
}
if (!page) throw new Error('aucune fenêtre Cowork après 60 s');
const pageErrors = [];
const consoleErrors = [];
const failedRequests = [];
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push({ text: message.text(), location: message.location() });
});
page.on('requestfailed', (request) => failedRequests.push({ url: request.url(), error: request.failure()?.errorText }));
await page.waitForSelector('[data-testid=onboarding-skip]', { timeout: 60000 });

function resize(w, h) {
  const ids = execSync(`DISPLAY=:${display} xdotool search --onlyvisible --name ""`).toString().trim().split('\n');
  for (const wid of ids) { try { execSync(`DISPLAY=:${display} xdotool windowsize ${wid} ${w} ${h} windowmove ${wid} 0 0`); } catch { /* fenêtre auxiliaire */ } }
}
resize(1440, 900);
await sleep(1500);
mesures.fenetre = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));

const ev = (expr) => page.evaluate(expr);
const shot = async (nom) => {
  await page.mouse.move(5, 895);
  await sleep(700);
  const file = path.join(outDir, `${pre}-${nom}.png`);
  await page.screenshot({ path: file });
  return file;
};
const click = async (sel) => { await page.locator(sel).first().click(); await sleep(700); };
const clickText = async (re, scope = 'document') => { await ev(`[...${scope}.querySelectorAll('button')].find(b=>${re}.test(b.innerText.trim()))?.click()`); await sleep(900); };
async function etape(nom, fn) {
  try { mesures.etapes[nom] = (await fn()) ?? 'ok'; } catch (error) { mesures.echecs.push(`${nom}: ${String(error).slice(0, 300)}`); }
}

await click('[data-testid=onboarding-skip]');
await sleep(1200);
await clickText('/^Skip$|^Passer$/');
await ev(`window.useAppStore.getState().setShowOnboardingTour(false)`);

async function setLang(lang) {
  await click('[data-testid=rail-settings]');
  await sleep(1000);
  await click('[data-testid=settings-tab-general]');
  await sleep(800);
  await clickText(lang === 'fr' ? '/^Français$/' : '/^English$/');
  await sleep(1000);
  await ev(`window.useAppStore.getState().setShowSettings(false)`);
  await sleep(600);
}
const setTheme = async (theme) => { await ev(`window.useAppStore.getState().updateSettings({theme:'${theme}'})`); await sleep(900); };

// ── Accès aux onglets : sélecteurs E9, ou libellés de la base ──────────────────────────────────────
async function tab(name) {
  if (apres || name === 'versions' || name === 'secrets') return click(`[data-testid=studio-tab-${name}]`);
  const re = name === 'preview' ? '/^(Preview|Aperçu)$/' : '/^(Editor|Éditeur)$/';
  await clickText(re, `document.querySelector('[data-testid=studio-toolbar]')`);
}
async function drawer(which) {
  if (which === 'console') return click('[data-testid=studio-bottom-console]');
  if (apres) return click('[data-testid=studio-bottom-terminal]');
  await ev(`document.querySelector('[data-testid=studio-bottom-console]').parentElement.querySelector('[role=tab]').click()`);
  await sleep(700);
}

/** Session de projet (renderer seulement) puis App Studio ; StudioView est monté à neuf. */
async function openStudio(id, lang) {
  const msgs = lang === 'fr'
    ? ['Crée une petite application de tâches avec un bouton Ajouter.', 'J’ai créé index.html, style.css et src/app.js.\n\n(Conversation de démonstration injectée dans l’état de l’interface — aucun modèle n’a été appelé.)']
    : ['Build a small to-do app with an Add button.', 'I created index.html, style.css and src/app.js.\n\n(Demo conversation injected into the UI state — no model was called.)'];
  await ev(`(() => { const s = window.useAppStore.getState(); const now = Date.now();
    s.setPrimaryView('home');
    if (!s.sessions.some((x) => x.id === '${id}')) s.addSession({ id: '${id}', title: ${JSON.stringify(lang === 'fr' ? 'Application de tâches' : 'To-do app')}, status: 'idle', cwd: ${JSON.stringify(projet)}, mountedPaths: [], allowedTools: [], memoryEnabled: false, createdAt: now, updatedAt: now });
    s.setMessages('${id}', [
      { id: '${id}-u1', sessionId: '${id}', role: 'user', timestamp: now-60000, content: [{ type: 'text', text: ${JSON.stringify(msgs[0])} }] },
      { id: '${id}-a1', sessionId: '${id}', role: 'assistant', timestamp: now-30000, content: [{ type: 'text', text: ${JSON.stringify(msgs[1])} }] },
    ]);
  })()`);
  await sleep(600);
  await ev(`(() => { const s = window.useAppStore.getState(); s.setPrimaryView('studio'); s.setActiveSession('${id}'); })()`);
  await page.waitForSelector('[data-testid=studio-toolbar]', { timeout: 30000 });
  await sleep(1500);
}

const mesure = () => ev(`(() => {
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 ? { x: Math.round(r.x), w: Math.round(r.width), h: Math.round(r.height) } : null; };
  const bolt = document.querySelector('[data-testid=studio-bolt]');
  const grid = bolt ? [...bolt.children].find((c) => c.classList.contains('grid')) : null;
  const nav = document.querySelector('nav[aria-label="Project files"], nav[aria-label="Fichiers du projet"]');
  const frame = document.querySelector('[data-testid=studio-preview-frame]');
  const consoleTab = document.querySelector('[data-testid=studio-bottom-console]');
  const tablist = consoleTab ? consoleTab.closest('[role=tablist]') : null;
  const bas = tablist ? tablist.parentElement.parentElement : null;
  return {
    demandes: box(grid && grid.children[0]),
    zoneDroite: box(grid && grid.children[1]),
    apercu: box(frame),
    arbre: box(nav),
    bas: box(${apres ? `document.querySelector('[data-testid=studio-drawer]')` : 'bas'}),
    debordementHorizontal: bolt ? bolt.scrollWidth - bolt.clientWidth : null,
    pastilleErreurConsole: !!(consoleTab && consoleTab.querySelector('.bg-red-500')),
  };
})()`);

async function waitFrame() {
  for (let i = 0; i < 60; i++) {
    const ok = await ev(`(() => { const f = document.querySelector('[data-testid=studio-preview-frame]'); return !!f && f.getBoundingClientRect().width > 0; })()`);
    if (ok) return true;
    await sleep(1000);
  }
  return false;
}

// ── Série principale : en/fr × clair/sombre ─────────────────────────────────────────────────────────
const variants = [['en', 'light'], ['en', 'dark'], ['fr', 'light'], ['fr', 'dark']];
let currentLang = 'en';
for (const [lang, theme] of variants) {
  if (lang !== currentLang) { await setLang(lang); currentLang = lang; }
  await setTheme(theme);
  const v = `${lang}-${theme === 'light' ? 'clair' : 'sombre'}`;
  await openStudio(`studio-e9-${lang}`, lang);
  await etape(`${v}-ouverture`, async () => ({ ongletParDefaut: await ev(`[...document.querySelectorAll('[data-testid=studio-toolbar] button')].find((b) => b.className.includes('bg-background'))?.innerText.trim() ?? null`), ...(await mesure()) }));
  if (!apres) await tab('preview');
  await etape(`${v}-apercu`, async () => { const frame = await waitFrame(); await sleep(1500); const m = await mesure(); await shot(`${v}-1-apercu`); return { frame, ...m }; });
  await etape(`${v}-code`, async () => { await tab('code'); const m = await mesure(); await shot(`${v}-2-code`); return m; });
  await etape(`${v}-secrets`, async () => { await tab('secrets'); await sleep(800); await shot(`${v}-3-secrets`); return mesure(); });
  await etape(`${v}-versions`, async () => { await tab('versions'); await sleep(800); await shot(`${v}-4-versions`); return mesure(); });
  await etape(`${v}-console`, async () => { await tab('preview'); await waitFrame(); await drawer('console'); await sleep(1200); const m = await mesure(); await shot(`${v}-5-console`); return m; });
  await etape(`${v}-terminal`, async () => { await drawer('terminal'); await sleep(1200); const m = await mesure(); await shot(`${v}-6-terminal`); return m; });
}

// ── Scénarios (anglais, clair) ──────────────────────────────────────────────────────────────────────
await setLang('en');
await setTheme('light');
await openStudio('studio-e9-en', 'en');
const cmText = () => ev(`(() => { const c = [...document.querySelectorAll('.cm-content')].find((el) => el.getBoundingClientRect().width > 0); return c ? c.innerText : null; })()`);
const dirtyVisible = () => ev(`[...document.querySelectorAll('span[aria-label]')].some((s) => /^(Modified|Modifié)$/.test(s.getAttribute('aria-label')) && s.getBoundingClientRect().width > 0)`);
const MARQUE = '// E9 : modification non enregistree';

await etape('scenario-edition-non-enregistree', async () => {
  await tab('code');
  const treeBtn = (name) => ev(`[...document.querySelectorAll('nav[aria-label] button')].find((b) => b.innerText.trim() === ${JSON.stringify(name)})?.click()`);
  await treeBtn('src'); await sleep(500);
  await treeBtn('app.js'); await sleep(1500);
  const content = page.locator('.cm-content').first();
  await content.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(`\n${MARQUE}`);
  await sleep(600);
  const avantAllerRetour = { marque: (await cmText())?.includes(MARQUE) ?? false, pastilleModifie: await dirtyVisible() };
  await shot('scenario-1-edition-non-enregistree');
  await tab('preview'); await sleep(1200);
  await tab('code'); await sleep(1200);
  const apresAllerRetour = { marque: (await cmText())?.includes(MARQUE) ?? false, pastilleModifie: await dirtyVisible() };
  await shot('scenario-2-retour-dans-code');
  await page.locator('.cm-content').first().click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Control+z');
  await sleep(600);
  const apresAnnuler = { marque: (await cmText())?.includes(MARQUE) ?? false };
  const disque = fs.readFileSync(path.join(projet, 'src', 'app.js'), 'utf8') === appJsAvant;
  return { avantAllerRetour, apresAllerRetour, ctrlZRetireLaMarque: !apresAnnuler.marque && apresAllerRetour.marque, fichierSurDisqueIntact: disque };
});

await etape('scenario-console', async () => {
  await tab('preview'); await waitFrame(); await sleep(2500);
  const m = await mesure();
  await shot('scenario-3-console-pastille');
  await drawer('console'); await sleep(1000);
  const erreurVisible = await ev(`(document.querySelector('[data-testid=studio-console]')?.innerText ?? '').includes("reading 'map'")`);
  await click('[data-testid=studio-console-attach]');
  await sleep(800);
  const puce = await ev(`document.querySelector('[data-testid=studio-attachment-journaux]')?.innerText ?? null`);
  await shot('scenario-4-console-jointe');
  return { pastilleTiroir: m.pastilleErreurConsole, erreurVisible, puce };
});

await etape('scenario-selection', async () => {
  await tab('preview'); await waitFrame(); await sleep(1000);
  await click('[data-testid=preview-select]');
  await sleep(1500);
  const frame = page.frames().find((f) => f.url().startsWith('http://127.0.0.1'));
  if (!frame) throw new Error('frame de l’aperçu introuvable');
  await frame.locator('button.btn-primary').click();
  await sleep(2500);
  const puce = await ev(`document.querySelector('[data-testid=studio-attachment-cible]')?.innerText ?? null`);
  await page.getByLabel('Iteration message').fill('Make this button rounder and green');
  await sleep(500);
  await shot('scenario-5-cible-jointe');
  let ouvreCode = null;
  if (apres && (await page.locator('[data-testid=studio-attachment-cible-open]').count())) {
    await click('[data-testid=studio-attachment-cible-open]');
    await sleep(1500);
    ouvreCode = await ev(`({ onglet: document.querySelector('[data-testid=studio-tab-code]').getAttribute('aria-selected'), fichier: [...document.querySelectorAll('[data-testid=studio-panel-code] header span')].map((s) => s.innerText).find((t) => t.includes('.')) ?? null, puceToujoursJointe: !!document.querySelector('[data-testid=studio-attachment-cible]') })`);
    ouvreCode.marqueModifieSurLeNouveauFichier = await dirtyVisible();
    await shot('scenario-6-cible-ouvre-code');
  }
  return { puce, ouvreCode, envoi: 'non envoyé : aucun modèle dans ce profil isolé' };
});

await etape('scenario-fichiers-techniques', async () => {
  await tab('code');
  if (apres) { await click('[data-testid=studio-tree-technical-toggle]'); await sleep(600); }
  const arbre = await ev(`[...document.querySelectorAll('nav[aria-label] li > div')].map((d) => d.innerText.trim()).filter(Boolean)`);
  const cadenasStyle = await ev(`!!document.querySelector('[data-testid="studio-locked-style.css"]')`);
  const groupe = apres ? await ev(`document.querySelector('[data-testid=studio-tree-technical]')?.innerText ?? null`) : null;
  await shot('scenario-7-fichiers-techniques');
  return { arbre, cadenasStyle, groupe };
});

// ── Fenêtre étroite : aperçu, Code, terminal utilisable (vraie commande dans le dossier du projet) ──
resize(1024, 768);
await sleep(1800);
await etape('etroit', async () => {
  const fenetre = await ev(`({ w: innerWidth, h: innerHeight })`);
  await tab('preview'); await sleep(1000);
  // Tiroir replié (état par défaut) pour mesurer l'aperçu ; la base garde son bas permanent.
  if (apres && (await ev(`document.querySelector('[data-testid=studio-drawer]')?.getAttribute('data-state')`)) === 'open') await click('[data-testid=studio-drawer-toggle]');
  const mApercu = await mesure();
  await shot('etroit-1-apercu');
  await tab('code'); await sleep(800);
  const mCode = await mesure();
  await shot('etroit-2-code');
  await tab('preview');
  await drawer('terminal'); await sleep(1200);
  const xterm = page.locator('.xterm-helper-textarea').first();
  await xterm.focus();
  await page.keyboard.type('echo e9-terminal-ok');
  await page.keyboard.press('Enter');
  await sleep(2500);
  const lignes = () => ev(`(() => { const r = [...document.querySelectorAll('.xterm-rows')].find((el) => el.getBoundingClientRect().width > 0); return r ? r.innerText : ''; })()`);
  const apresCommande = await lignes();
  const largeurXterm = await ev(`(() => { const s = [...document.querySelectorAll('.xterm-screen')].find((el) => el.getBoundingClientRect().width > 0); return s ? Math.round(s.getBoundingClientRect().width) : null; })()`);
  await shot('etroit-3-terminal');
  let historique = null;
  if (apres) {
    await click('[data-testid=studio-drawer-toggle]'); await sleep(600);
    await click('[data-testid=studio-drawer-toggle]'); await sleep(1200);
    await page.locator('.xterm-helper-textarea').first().focus();
    await page.keyboard.press('ArrowUp');
    await sleep(800);
    const texte = await lignes();
    historique = { occurrencesCommande: (texte.match(/echo e9-terminal-ok/g) ?? []).length };
    await shot('etroit-4-terminal-apres-repli-fleche-haut');
  }
  return {
    fenetre,
    apercu: mApercu,
    code: mCode,
    terminal: { sortieVisible: apresCommande.split('\n').some((l) => l.includes('e9-terminal-ok') && !l.includes('echo')), largeurXterm, historique, extrait: apresCommande.split('\n').filter((l) => l.includes('e9-terminal-ok')).slice(0, 4) },
  };
});
// Largeur minimale de la fenêtre (minWidth 800 du processus principal).
resize(800, 700);
await sleep(1800);
await etape('minimal', async () => {
  const fenetre = await ev(`({ w: innerWidth, h: innerHeight })`);
  if (apres && (await ev(`document.querySelector('[data-testid=studio-drawer]')?.getAttribute('data-state')`)) === 'open') await click('[data-testid=studio-drawer-toggle]');
  await tab('preview'); await sleep(1000);
  const apercu = await mesure();
  const onglets = await ev(`[...document.querySelectorAll('[data-testid=studio-toolbar] button')].map((b) => ({ texte: b.innerText.trim(), nom: b.getAttribute('aria-label'), largeur: Math.round(b.getBoundingClientRect().width) }))`);
  await shot('minimal-800-1-apercu');
  await tab('code'); await sleep(800);
  const code = await mesure();
  await shot('minimal-800-2-code');
  return { fenetre, apercu, code, onglets };
});
resize(1440, 900);

// Le TypeError « reading 'map' » est le défaut VOLONTAIRE de l'application de démonstration (frame de
// l'aperçu, relayé par la console) ; il est compté à part des erreurs de Cowork.
mesures.erreursDeLAppDemo = pageErrors.filter((e) => e.includes("reading 'map'")).length;
mesures.erreursDePage = pageErrors.filter((e) => !e.includes("reading 'map'"));
mesures.erreursConsole = consoleErrors;
mesures.requetesEnEchec = failedRequests;
fs.writeFileSync(path.join(outDir, `${pre}-mesures.json`), JSON.stringify(mesures, null, 2));
console.log(JSON.stringify(mesures, null, 2));
await browser.close().catch(() => {});
process.exit(mesures.echecs.length || mesures.erreursDePage.length || consoleErrors.length ? 1 : 0);
