// Recette visuelle E8 (plan Cowork 2.4) — même série avant (base ae9731725a) et après (tête E8).
// usage : node serie-e8.mjs <port-cdp> <port-inspect> <display> <dossier-sortie> <avant|apres> <espaces>
// Prérequis : une construction lancée par lancer.sh (Xvfb, profil et HOME isolés, inspecteur du main),
// `dist/` du core compilé (`npx tsc -p .` à la racine), xdotool, deux dépôts git `espace-A` et
// `espace-B` dans <espaces> (mêmes noms de fichiers, README.md pour l'aperçu).
// Aucun modèle n'est appelé. Les états « vide / fichier produit / diff / aperçu » sont injectés dans le
// store du renderer par les mêmes actions que useIPC (addTraceStep, updateTraceStep, addDiffPreview,
// setPreviewFilePath) ; la preuve A/B (après seulement) passe par le VRAI moteur du processus principal
// et la VRAIE IPC « Annuler ce tour », fichiers mesurés par SHA-256.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const coreDist = path.join(repo, 'dist');
const require = createRequire(path.join(repo, 'cowork', 'package.json'));
const { chromium } = require('playwright-core');

const [port, inspectPort, display, outDir, pre, espaces] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const mesures = { pre };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const espaceA = path.join(espaces, 'espace-A');
const espaceB = path.join(espaces, 'espace-B');

let browser;
for (let i = 0; i < 60; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`); break; } catch { await sleep(1000); } }
let page;
for (let i = 0; i < 60 && !page; i++) {
  page = browser.contexts().flatMap((c) => c.pages()).find((p) => !p.url().startsWith('devtools'));
  if (!page) await sleep(1000);
}
if (!page) throw new Error('aucune fenêtre Cowork après 60 s');
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));
await page.waitForSelector('[data-testid=onboarding-skip]', { timeout: 60000 });

function resize(w, h) {
  const ids = execSync(`DISPLAY=:${display} xdotool search --onlyvisible --name ""`).toString().trim().split('\n');
  for (const wid of ids) { try { execSync(`DISPLAY=:${display} xdotool windowsize ${wid} ${w} ${h} windowmove ${wid} 0 0`); } catch { /* fenêtre auxiliaire */ } }
}
resize(1440, 900);
await sleep(1500);
mesures.fenetre = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));

const ev = (expr) => page.evaluate(expr);
const shot = async (nom, clip) => {
  await page.mouse.move(1430, 890);
  await sleep(700);
  const file = path.join(outDir, `${pre}-${nom}.png`);
  await page.screenshot({ path: file, ...(clip ? { clip } : {}) });
  return file;
};
const click = async (sel) => { await page.locator(sel).first().click(); await sleep(600); };
const clickText = async (re) => { await ev(`[...document.querySelectorAll('button')].find(b=>${re}.test(b.innerText.trim()))?.click()`); await sleep(900); };

// Premier lancement : assistant et visite passés.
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

/** Fil de démonstration (renderer seulement), dossier = espace réel pour l'aperçu. */
async function injectThread(id, title) {
  await ev(`(() => { const s = window.useAppStore.getState(); const now = Date.now();
    s.addSession({ id: '${id}', title: ${JSON.stringify(title)}, status: 'idle', cwd: ${JSON.stringify(espaceA)}, mountedPaths: [], allowedTools: [], memoryEnabled: false, createdAt: now, updatedAt: now });
    s.setMessages('${id}', [
      { id: '${id}-u1', sessionId: '${id}', role: 'user', timestamp: now-60000, content: [{ type: 'text', text: 'Ajoute une page de connexion et mets à jour la configuration.' }] },
      { id: '${id}-a1', sessionId: '${id}', role: 'assistant', timestamp: now-30000, content: [{ type: 'text', text: 'Je crée src/login.ts et je modifie app.txt.\\n\\n(Conversation de démonstration injectée dans l’état de l’interface — aucun modèle n’a été appelé.)' }] },
    ]);
    s.openSession ? s.openSession('${id}') : (s.setActiveSession('${id}'), s.setPrimaryView('threads','chat'));
  })()`);
  await sleep(1200);
}
async function liveWrite(id) {
  await ev(`window.useAppStore.getState().addTraceStep('${id}', { id: '${id}-w1', type: 'tool_call', status: 'running', title: 'write_file', toolName: 'write_file', toolInput: { path: 'src/login.ts' }, timestamp: Date.now() })`);
  await sleep(400);
  await ev(`window.useAppStore.getState().updateTraceStep('${id}', '${id}-w1', { status: 'completed', duration: 420 })`);
  await sleep(1200);
}
async function addDiff(id) {
  await ev(`window.useAppStore.getState().addDiffPreview('${id}', { turnId: 1, sessionId: '${id}', timestamp: Date.now(), status: 'pending', diffs: [
    { path: 'src/login.ts', action: 'create', linesAdded: 12, linesRemoved: 0, excerpt: '+export function login(user: string, password: string) {\\n+  if (!user || !password) throw new Error(\\'missing credentials\\');\\n+  return { user, token: crypto.randomUUID() };\\n+}' },
    { path: 'app.txt', action: 'modify', linesAdded: 1, linesRemoved: 1, excerpt: '-mode=demo\\n+mode=login' } ] })`);
  await sleep(1200);
}
const typeDraft = async () => {
  const box = page.locator('[data-testid=message-composer] textarea').first();
  if (await box.count()) { await box.fill('Brouillon en cours : vérifier aussi le mot de passe oublié'); await sleep(300); }
};
const draftValue = () => ev(`document.querySelector('[data-testid=message-composer] textarea')?.value ?? null`);

const variants = [['en', 'light'], ['en', 'dark'], ['fr', 'light'], ['fr', 'dark']];
let currentLang = 'en';
for (const [lang, theme] of variants) {
  if (lang !== currentLang) { await setLang(lang); currentLang = lang; }
  await setTheme(theme);
  const v = `${lang}-${theme === 'light' ? 'clair' : 'sombre'}`;
  const id = `demo-${v}`;
  await injectThread(id, lang === 'fr' ? 'Page de connexion' : 'Login page');
  await typeDraft();
  await shot(`${v}-1-vide`);
  await liveWrite(id);
  mesures[`${v}-live`] = await ev(`({ resultat: !!document.querySelector('[data-testid=result-panel]'), replie: !!document.querySelector('[data-testid=result-panel-collapsed]'), rail: !!document.querySelector('[data-testid=universal-preview-rail]'), vue: window.useAppStore.getState().primaryView })`);
  mesures[`${v}-brouillon`] = await draftValue();
  await shot(`${v}-2-fichier-produit-live`);
  await addDiff(id);
  if (pre === 'apres') {
    await ev(`window.useAppStore.getState().openResultPanel('${id}','changes')`);
    await sleep(800);
    await ev(`document.querySelector('[data-testid="result-change-src/login.ts"]')?.click()`);
  } else {
    // Avant E8 : les diffs ne se voyaient que dans la section Activité de Fils.
    await ev(`window.useAppStore.getState().setPrimaryView('threads','activity')`);
    await sleep(800);
    await ev(`[...document.querySelectorAll('[data-testid=activity-pane] button')].find(b=>/login\\.ts/.test(b.innerText))?.click()`);
  }
  await sleep(1000);
  await shot(`${v}-3-diff`);
  if (pre !== 'apres') { await ev(`window.useAppStore.getState().setPrimaryView('threads','chat')`); await sleep(800); }
  await ev(`window.useAppStore.getState().setPreviewFilePath(${JSON.stringify(path.join(espaceA, 'README.md'))})`);
  await sleep(1800);
  await shot(`${v}-4-apercu`);
  if (pre === 'apres') {
    await ev(`window.useAppStore.getState().patchResultPanel('${id}', { tab: 'journal' })`);
    await sleep(900);
    await shot(`${v}-5-journal`);
    await click('[data-testid=thread-header-more]');
    await sleep(600);
    await shot(`${v}-6-entete-plus`);
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
    await sleep(400);
  }
  await shot(`${v}-7-entete`, { x: 0, y: 0, width: 1440, height: 140 });
  mesures[`${v}-entete`] = await ev(`(() => { const h = document.querySelector('[data-testid=thread-header]') || document.querySelector('h2')?.closest('div.relative'); if (!h) return null; return [...h.querySelectorAll('button')].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length; })()`);
}

// Recette étroite (1024×768), fil ouvert, Résultat ouvert.
await setLang('en'); currentLang = 'en';
await setTheme('light');
await injectThread('demo-etroit', 'Narrow window');
await liveWrite('demo-etroit');
if (pre !== 'apres') await ev(`document.querySelector('[data-testid=universal-preview-rail-collapsed] button')?.click()`);
resize(1024, 768);
await sleep(1800);
mesures.etroit = await ev(`(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  const composer = document.querySelector('[data-testid=message-composer]');
  const box = composer?.querySelector('textarea');
  const panel = document.querySelector('[data-testid=result-panel]') || document.querySelector('[data-testid=universal-preview-rail]');
  return { fenetre: { w: innerWidth, h: innerHeight }, champ: r(composer), saisie: r(box), panneau: r(panel), disposition: panel?.getAttribute('data-layout') ?? null,
    listeRepliee: !!document.querySelector('[data-testid=thread-list-collapsed]'),
    champVisible: !!box && box.getBoundingClientRect().width > 120 && box.getBoundingClientRect().bottom <= innerHeight,
    champCliquable: (() => { if (!box) return false; const b = box.getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return top === box || box.contains(top); })() };
})()`);
await shot('etroit-1024x768');
resize(1440, 900);
await sleep(1200);

// Preuve A/B dans l'application réelle (après seulement).
if (pre === 'apres') {
  const sha = (dir, f) => { const p = path.join(dir, f); return fs.existsSync(p) ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16) : 'ABSENT'; };
  const FILES = ['app.txt', 'src/neuf.txt'];
  const hashes = () => ({ A: Object.fromEntries(FILES.map((f) => [f, sha(espaceA, f)])), B: Object.fromEntries(FILES.map((f) => [f, sha(espaceB, f)])) });
  // 1. Deux vraies sessions (base de données du processus principal), dossiers A et B. Fournisseur :
  // Ollama local avec un modèle volontairement absent — le tour réel du runner échoue vite, sans
  // génération ni appel distant ; seul l'enregistrement du tour (instantanés) nous intéresse ici.
  mesures.ab_config = await ev(`window.electronAPI.config.save({ provider: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'e8-modele-absent:latest', apiKey: '' }).then(r => JSON.stringify(r).slice(0, 200)).catch(e => 'erreur ' + e.message)`);
  await sleep(1500);
  for (const [title, cwd] of [['Fil A réel', espaceA], ['Fil B réel', espaceB]]) {
    await ev(`window.electronAPI.send({ type: 'session.start', payload: { title: ${JSON.stringify(title)}, prompt: 'Bonjour', cwd: ${JSON.stringify(cwd)} } })`);
    await sleep(2500);
  }
  await sleep(4000);
  // Le store du renderer relit la liste du main (les sessions créées par un envoi brut n'y sont pas encore).
  await ev(`window.electronAPI.send({ type: 'session.list', payload: {} })`);
  await sleep(2000);
  const ids = await ev(`(() => { const s = window.useAppStore.getState().sessions; return { A: s.find(x => x.cwd === ${JSON.stringify(espaceA)} && !x.id.startsWith('demo-'))?.id ?? null, B: s.find(x => x.cwd === ${JSON.stringify(espaceB)})?.id ?? null }; })()`);
  mesures.ab_sessions = ids;
  // 2. Tours A, B, A produits par le VRAI moteur du processus principal (même appel que le runner).
  const targets = await (await fetch(`http://127.0.0.1:${inspectPort}/json`)).json();
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let n = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) pend.get(m.id)(m); };
  const main = (expression) => new Promise((r) => { const i = ++n; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }).then((m) => m.result?.result?.value ?? m.result ?? m.error);
  const turn = (sid, cwd, writes) => main(`(async () => {
    const req = process.getBuiltinModule('module').createRequire(${JSON.stringify(coreDist + '/')});
    const fs = process.getBuiltinModule('fs'); const p = process.getBuiltinModule('path');
    const m = req(${JSON.stringify(path.join(coreDist, 'checkpoints', 'ghost-snapshot.js'))});
    const mgr = m.getGhostSnapshotManager(${JSON.stringify(cwd)});
    const snap = await mgr.createSnapshot('Turn: ' + ${JSON.stringify(writes.label)}, { sessionId: ${JSON.stringify(sid)} });
    for (const [f, c] of ${JSON.stringify(writes.files)}) { fs.mkdirSync(p.dirname(p.join(${JSON.stringify(cwd)}, f)), { recursive: true }); fs.writeFileSync(p.join(${JSON.stringify(cwd)}, f), c); }
    const done = await mgr.completeTurn(snap.id);
    return { snap: snap.id, files: done && done.files };
  })()`);
  mesures.ab_tours = [];
  mesures.ab_tours.push(await turn(ids.A, espaceA, { label: 'A1 modifie app.txt', files: [['app.txt', 'A v1\n']] }));
  mesures.ab_avantB = hashes();
  mesures.ab_tours.push(await turn(ids.B, espaceB, { label: 'B1 modifie app.txt et crée src/neuf.txt', files: [['app.txt', 'B v1\n'], ['src/neuf.txt', 'créé par B\n']] }));
  mesures.ab_apresB = hashes();
  mesures.ab_tours.push(await turn(ids.A, espaceA, { label: 'A2 modifie app.txt', files: [['app.txt', 'A v2\n']] }));
  mesures.ab_initial = hashes();
  ws.close();
  // 3. Interface : fil B, Résultat › Changements, « Annuler ce tour » (vraie IPC), puis « Rétablir ».
  await ev(`window.useAppStore.getState().openSession(${JSON.stringify(ids.B)})`);
  await sleep(1200);
  await ev(`window.useAppStore.getState().openResultPanel(${JSON.stringify(ids.B)}, 'changes')`);
  await sleep(2000);
  mesures.ab_titreAnnuler = await ev(`document.querySelector('[data-testid=result-undo]')?.getAttribute('title')`);
  await shot('ab-1-fil-B-avant-annulation');
  await click('[data-testid=result-undo]');
  await sleep(2500);
  mesures.ab_noticeAnnuler = await ev(`document.querySelector('[data-testid=result-notice]')?.innerText`);
  mesures.ab_apresAnnulerB = hashes();
  await shot('ab-2-fil-B-apres-annulation');
  await click('[data-testid=result-redo]');
  await sleep(2500);
  mesures.ab_noticeRetablir = await ev(`document.querySelector('[data-testid=result-notice]')?.innerText`);
  mesures.ab_apresRetablirB = hashes();
  await shot('ab-3-fil-B-apres-retablissement');
  // 4. Fil A : son propre dernier tour, inchangé jusqu'ici.
  await ev(`window.useAppStore.getState().openSession(${JSON.stringify(ids.A)})`);
  await sleep(1200);
  await ev(`window.useAppStore.getState().openResultPanel(${JSON.stringify(ids.A)}, 'changes')`);
  await sleep(1800);
  mesures.ab_titreAnnulerA = await ev(`document.querySelector('[data-testid=result-undo]')?.getAttribute('title')`);
  await shot('ab-4-fil-A-son-propre-tour');
  // 5. /undo tapé dans le champ du fil A : vraie commande slash (pont main → engine_action → IPC).
  mesures.ab_cibleAvantSlash = await ev(`(async () => { const r = await window.electronAPI.checkpoint.list(${JSON.stringify(ids.A)}); return r.ok && r.timeline.undoTarget && r.timeline.undoTarget.description; })()`);
  const box = page.locator('[data-testid=message-composer] textarea').first();
  const noticeId = () => ev(`window.useAppStore.getState().globalNotice?.id ?? null`);
  const before = await noticeId();
  await box.fill('/undo');
  await sleep(800);
  await box.press('Enter'); // la palette peut d'abord compléter la commande…
  await sleep(2500);
  // … une seconde Entrée seulement si la commande n'a pas encore été exécutée (aucune notice nouvelle).
  if ((await noticeId()) === before) { await box.press('Enter'); await sleep(2500); }
  mesures.ab_slashEntrees = (await noticeId()) === before ? 'aucune notice' : 'exécutée';
  mesures.ab_slashNotice = await ev(`window.useAppStore.getState().globalNotice`);
  mesures.ab_apresSlashA = hashes();
  await shot('ab-5-fil-A-apres-slash-undo');
  // 6. Raccourcis dans l'application réelle (gestionnaire d'App.tsx) : liaison PERSONNALISÉE pour
  // « Activité des fichiers », puis Ctrl+\ par défaut. Ils doivent ouvrir / replier le Résultat du fil.
  // Liaison PERSISTÉE (même stockage que la boîte des raccourcis), relue au rechargement de la fenêtre.
  await ev(`localStorage.setItem('cowork.shortcuts.v1', JSON.stringify({ fileActivity: 'Mod+Shift+Y' }))`);
  await page.reload();
  await page.waitForSelector('[data-testid=new-shell]', { timeout: 60000 });
  await sleep(2500);
  await ev(`window.useAppStore.getState().setShowOnboardingTour?.(false)`);
  await ev(`window.useAppStore.getState().openSession(${JSON.stringify(ids.A)})`);
  await sleep(1500);
  mesures.raccourci_depart = await ev(`window.useAppStore.getState().resultPanels[${JSON.stringify(ids.A)}] ?? null`);
  await page.mouse.click(560, 450);
  await page.keyboard.press('Control+Shift+E');
  await sleep(700);
  mesures.raccourci_defautRemplace = await ev(`({ resultat: window.useAppStore.getState().resultPanels[${JSON.stringify(ids.A)}], volet: window.useAppStore.getState().showFileActivity })`);
  await page.keyboard.press('Control+Shift+Y');
  await sleep(900);
  mesures.raccourci_personnalise = await ev(`({ resultat: window.useAppStore.getState().resultPanels[${JSON.stringify(ids.A)}], volet: window.useAppStore.getState().showFileActivity, voletDom: !!document.querySelector('[data-testid=file-activity-panel]') })`);
  await shot('raccourci-personnalise-fichiers');
  await page.keyboard.press('Control+Backslash');
  await sleep(900);
  mesures.raccourci_split = await ev(`({ resultat: window.useAppStore.getState().resultPanels[${JSON.stringify(ids.A)}], split: window.useAppStore.getState().splitPaneEnabled })`);
  await ev(`localStorage.removeItem('cowork.shortcuts.v1')`);
  mesures.ab_inconnue = await ev(`window.electronAPI.checkpoint.undo('session-inexistante')`);
  mesures.ab_sansId = await ev(`window.electronAPI.checkpoint.undo()`);

  // 7. Reprises 1 et 2 (revues Codex) : chemins équivalents ou imbriqués, avec de VRAIES sessions.
  //    C : même dossier écrit `/c` et `/c/` ; D : racine et lien symbolique vers son sous-dossier ;
  //    F : dépôt parent et dépôt git ENFANT (le parent suivait déjà ses fichiers) ; tours chevauchés
  //    (A ouvre, B ouvre, A écrit et ferme, B écrit et ferme) → annuler B doit refuser sans rien
  //    toucher. E : racine puis sous-dossier, tours successifs → annuler B ne retire que B.
  //    G : un seul fil dont le dossier est « lien/.. » (lien vers real/sub) → le tour doit exister dans
  //    real/ et s'annuler. Les écritures visent le chemin PHYSIQUE (path.join réduirait « lien/.. »).
  //    Reprise 3 : H = F avec un dépôt enfant nommé « ..inner » ; I = un fil qui CRÉE « ..result.txt »
  //    → après annulation le fichier doit avoir disparu (ABSENT), pas seulement être annoncé annulé.
  const mkRepo = (dir, files) => {
    fs.mkdirSync(dir, { recursive: true });
    execSync('git init -q && git config user.email e8@example.invalid && git config user.name E8', { cwd: dir });
    for (const [f, c] of files) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
    execSync('git add -A && git commit -qm init', { cwd: dir });
  };
  const espaceC = path.join(espaces, 'espace-C');
  const espaceD = path.join(espaces, 'espace-D');
  const espaceE = path.join(espaces, 'espace-E');
  const espaceF = path.join(espaces, 'espace-F');
  const realG = path.join(espaces, 'espace-G', 'real');
  const espaceH = path.join(espaces, 'espace-H');
  const espaceI = path.join(espaces, 'espace-I');
  const lienD = path.join(espaces, 'lien-vers-D-sub');
  const lienG = path.join(espaces, 'espace-G', 'lien-vers-G-sub');
  mkRepo(espaceC, [['a.txt', 'a0\n'], ['b.txt', 'b0\n']]);
  mkRepo(espaceD, [['sub/a.txt', 'a0\n'], ['sub/b.txt', 'b0\n']]);
  mkRepo(espaceE, [['sub/a.txt', 'a0\n'], ['sub/b.txt', 'b0\n']]);
  mkRepo(espaceF, [['inner/a.txt', 'a0\n'], ['inner/b.txt', 'b0\n']]);
  mkRepo(path.join(espaceF, 'inner'), []);
  mkRepo(realG, [['f.txt', 'f0\n'], ['sub/k.txt', 'k\n']]);
  mkRepo(espaceH, [['..inner/a.txt', 'a0\n'], ['..inner/b.txt', 'b0\n']]);
  mkRepo(path.join(espaceH, '..inner'), []);
  mkRepo(espaceI, [['keep.txt', 'k\n']]);
  fs.symlinkSync(path.join(espaceD, 'sub'), lienD);
  fs.symlinkSync(path.join(realG, 'sub'), lienG);
  const cas = {
    C: { root: espaceC, A: espaceC, B: `${espaceC}/`, fileA: 'a.txt', fileB: 'b.txt', chevauches: true },
    D: { root: espaceD, A: espaceD, B: lienD, fileA: 'sub/a.txt', fileB: 'sub/b.txt', chevauches: true },
    E: { root: espaceE, A: espaceE, B: path.join(espaceE, 'sub'), fileA: 'sub/a.txt', fileB: 'sub/b.txt', chevauches: false },
    F: { root: espaceF, A: espaceF, B: path.join(espaceF, 'inner'), fileA: 'inner/a.txt', fileB: 'inner/b.txt', chevauches: true },
    G: { root: realG, A: null, B: `${lienG}/..`, fileA: null, fileB: 'f.txt', chevauches: false },
    H: { root: espaceH, A: espaceH, B: path.join(espaceH, '..inner'), fileA: '..inner/a.txt', fileB: '..inner/b.txt', chevauches: true },
    I: { root: espaceI, A: null, B: espaceI, fileA: null, fileB: '..result.txt', chevauches: false },
  };
  const titres = [];
  for (const [nom, c] of Object.entries(cas)) {
    for (const [suffixe, cwd] of [['A', c.A], ['B', c.B]]) {
      if (!cwd) continue;
      titres.push(`Fil ${nom}${suffixe}`);
      await ev(`window.electronAPI.send({ type: 'session.start', payload: { title: ${JSON.stringify(`Fil ${nom}${suffixe}`)}, prompt: 'Bonjour', cwd: ${JSON.stringify(cwd)} } })`);
      await sleep(2500);
    }
  }
  await sleep(3000);
  await ev(`window.electronAPI.send({ type: 'session.list', payload: {} })`);
  await sleep(2000);
  const idsAlias = await ev(`(() => { const s = window.useAppStore.getState().sessions; const r = {}; for (const t of ${JSON.stringify(titres)}) { const x = s.find((y) => y.title === t) || null; r[t] = x && { id: x.id, cwd: x.cwd }; } return r; })()`);
  mesures.alias_sessions = idsAlias;
  const targets2 = await (await fetch(`http://127.0.0.1:${inspectPort}/json`)).json();
  const ws2 = new WebSocket(targets2[0].webSocketDebuggerUrl);
  await new Promise((r) => (ws2.onopen = r));
  let n2 = 0; const pend2 = new Map();
  ws2.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend2.has(m.id)) pend2.get(m.id)(m); };
  const main2 = (expression) => new Promise((r) => { const i = ++n2; pend2.set(i, r); ws2.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })); }).then((m) => m.result?.result?.value ?? m.result ?? m.error);
  const engine = `const req = process.getBuiltinModule('module').createRequire(${JSON.stringify(coreDist + '/')}); const fs = process.getBuiltinModule('fs'); const p = process.getBuiltinModule('path'); const m = req(${JSON.stringify(path.join(coreDist, 'checkpoints', 'ghost-snapshot.js'))});`;
  const open = (sid, cwd, label) => main2(`(async () => { ${engine} const snap = await m.getGhostSnapshotManager(${JSON.stringify(cwd)}).createSnapshot('Turn: ' + ${JSON.stringify(label)}, { sessionId: ${JSON.stringify(sid)} }); return snap && snap.id; })()`);
  const writeClose = (cwd, snap, target, content) => main2(`(async () => { ${engine} const target = ${JSON.stringify(target)}; fs.mkdirSync(p.dirname(target), { recursive: true }); fs.writeFileSync(target, ${JSON.stringify(content)}); const done = await m.getGhostSnapshotManager(${JSON.stringify(cwd)}).completeTurn(${JSON.stringify(snap)}); return done && done.files; })()`);
  const sha2 = (dir, f) => { if (!f) return null; const q = path.join(dir, f); return fs.existsSync(q) ? crypto.createHash('sha256').update(fs.readFileSync(q)).digest('hex').slice(0, 16) : 'ABSENT'; };
  mesures.alias = {};
  for (const [nom, c] of Object.entries(cas)) {
    const A = c.A ? idsAlias[`Fil ${nom}A`] : null; const B = idsAlias[`Fil ${nom}B`];
    if ((c.A && !A) || !B) { mesures.alias[nom] = { erreur: 'sessions absentes' }; continue; }
    const cibleA = c.fileA && path.join(c.root, c.fileA);
    const cibleB = path.join(c.root, c.fileB);
    let tours;
    if (!A) {
      const sb = await open(B.id, c.B, `${nom}B écrit ${c.fileB}`);
      tours = { snapshotB: sb, fb: sb ? await writeClose(c.B, sb, cibleB, 'écrit par B\n') : null };
    } else if (!c.chevauches) {
      const sa = await open(A.id, c.A, `${nom}A écrit ${c.fileA}`);
      const fa = await writeClose(c.A, sa, cibleA, 'écrit par A\n');
      const sb = await open(B.id, c.B, `${nom}B écrit ${c.fileB}`);
      const fb = await writeClose(c.B, sb, cibleB, 'écrit par B\n');
      tours = { fa, fb };
    } else {
      const sa = await open(A.id, c.A, `${nom}A écrit ${c.fileA}`);
      const sb = await open(B.id, c.B, `${nom}B écrit ${c.fileB}`);
      const fa = await writeClose(c.A, sa, cibleA, 'écrit par A\n');
      const fb = await writeClose(c.B, sb, cibleB, 'écrit par B\n');
      tours = { fa, fb };
    }
    const avant = { a: sha2(c.root, c.fileA), b: sha2(c.root, c.fileB) };
    await ev(`window.useAppStore.getState().openSession(${JSON.stringify(B.id)})`);
    await sleep(1200);
    await ev(`window.useAppStore.getState().openResultPanel(${JSON.stringify(B.id)}, 'changes')`);
    await sleep(2000);
    const bouton = await ev(`(() => { const b = document.querySelector('[data-testid=result-undo]'); return b && { actif: !b.disabled, titre: b.getAttribute('title'), indice: document.querySelector('[data-testid=result-undo-hint]')?.innerText ?? null }; })()`);
    let resultat;
    if (bouton?.actif) {
      await click('[data-testid=result-undo]');
      await sleep(2500);
      resultat = await ev(`document.querySelector('[data-testid=result-notice]')?.innerText`);
    } else {
      resultat = await ev(`window.electronAPI.checkpoint.undo(${JSON.stringify(B.id)})`);
    }
    await shot(`alias-${nom}-fil-B`);
    const resultatA = A && c.chevauches ? await ev(`window.electronAPI.checkpoint.undo(${JSON.stringify(A.id)})`) : undefined;
    mesures.alias[nom] = { cwdA: A?.cwd ?? null, cwdB: B.cwd, tours, avant, bouton, resultat, resultatA, apres: { a: sha2(c.root, c.fileA), b: sha2(c.root, c.fileB) } };
  }
  ws2.close();
}

mesures.pageErrors = pageErrors;
fs.writeFileSync(path.join(outDir, `${pre}-mesures.json`), JSON.stringify(mesures, null, 2));
console.log(JSON.stringify({ fenetre: mesures.fenetre, etroit: mesures.etroit, pageErrors: pageErrors.length }, null, 0));
await browser.close().catch(() => {});
