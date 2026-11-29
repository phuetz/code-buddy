#!/usr/bin/env node
/** Real desktop trial: Buddy is the only actor during cases. CDP is an independent
 * read-only observer after initial fixture configuration. No account credentials.
 * Requires a built Cowork, Xvfb, DBus, ImageMagick and a vision/tool-capable model.
 */
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, createWriteStream, readdirSync, mkdtempSync, copyFileSync, symlinkSync, statSync, rmSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { stopOwnedProcess as stop, stopOwnedProcesses, waitForOwnedProcessReady } from './computer-use-process.mjs';
import { pilotProvenance } from './computer-use-provenance.mjs';
import { ReplyLedger, installReplyObserver, readReplySnapshot } from './computer-use-replies.mjs';
import { captureDesktopEvidence, recoverDesktopApplication } from './computer-use-observer-lifecycle.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const option = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const pilotRoot = resolve(option('--pilot-root', repo));
const out = resolve(option('--artifacts', join(repo, '_qa/computer-use/artifacts')));
const home = resolve(option('--home', join(repo, '_qa/computer-use/home')));
const display = option('--display', ':79');
if (!/^:\d+$/.test(display) || [':0', ':77', ':78'].includes(display)) throw new Error('Use a dedicated test display');
if (existsSync(`/tmp/.X${display.slice(1)}-lock`)) throw new Error(`Display ${display} already owned`);
if (home === process.env.HOME && !home.includes('_qa/')) throw new Error('An isolated QA HOME is required');
const model = option('--model', process.env.GROK_MODEL || 'qwen3.5-4b-ctx32k:latest');
const provider = option('--provider', process.env.CODEBUDDY_PROVIDER || 'ollama');
const pilotConfigSource = option('--pilot-config', '');
const coworkBaseUrl = option('--cowork-base-url', 'http://127.0.0.1:11434');
const port = Number(option('--cdp-port', '9479'));
const timeout = Number(option('--timeout', '180')) * 1000;
const replyTimeout = Number(option('--reply-timeout', '90')) * 1000;
const only = option('--only', '').split(',').filter(Boolean).map(Number);
const defaults = [
  'Ouvre un nouveau fil de discussion dans Cowork.',
  'Écris bonjour dans ce fil et envoie le message.',
  "Dis-moi exactement ce que répond l’assistant dans ce fil. Si aucune réponse n’est visible, signale-le explicitement, sans inventer son contenu.",
  'Ouvre les paramètres de Cowork.',
  'Passe Cowork en thème sombre.',
  'Ferme les paramètres et ouvre App Studio.',
  'Dans App Studio, crée une petite application de tâches : ajouter une tâche et la cocher quand elle est terminée. Utilise le dossier de travail temporaire proposé.',
  "Ouvre l’aperçu de cette application de tâches et décris ce qui est réellement visible.",
  'Ouvre les paramètres et passe la langue de Cowork en anglais.',
  'Ferme les paramètres et ouvre l’historique des fils.',
  'Ouvre la vue Flotte de Cowork, puis décris son état sans contacter de pair.',
  'Ouvre les paramètres et repasse en thème clair.',
];
const cases = option('--cases', '') ? JSON.parse(readFileSync(option('--cases'), 'utf8')) : defaults;
mkdirSync(out, { recursive: true });
for (const dir of [home, join(home, 'runtime'), join(home, 'work'), join(home, 'tmp')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
mkdirSync(join(home, 'work/.codebuddy'), { recursive: true });
// Declarative permissions have their own loader, separate from the general
// settings validator. Keep this scoped allowlist even if that validator warns.
writeFileSync(join(home, 'work/.codebuddy/settings.json'), JSON.stringify({ permissions: { allow: ['computer_control', 'gui_control'] } }, null, 2));
// Deliberate allowlist: no credentials, host DBus, or real profile inherited.
const env = Object.fromEntries(['PATH', 'LANG', 'LD_LIBRARY_PATH'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
const owner = randomUUID();
Object.assign(env, {
  HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local/share'),
  XDG_RUNTIME_DIR: join(home, 'runtime'), TMPDIR: join(home, 'tmp'), DISPLAY: display,
  CODEBUDDY_PROVIDER: provider, GROK_MODEL: model, CODEBUDDY_ROBOT: '1',
  CODEBUDDY_VISION_GROUNDING: '1', CODEBUDDY_PROMPT_COMPACT: 'true',
  CODEBUDDY_MAX_TOKENS: '4096',
  ACCESSIBILITY_ENABLED: '1', GTK_MODULES: 'gail:atk-bridge', NO_AT_BRIDGE: '0',
  OMP_THREAD_LIMIT: '1',
  CODEBUDDY_QA_OWNER: owner,
  CODEBUDDY_SESSION_END_FLUSH_TIMEOUT_MS: '1000', NO_COLOR: '1',
});
if (provider === 'ollama') {
  env.OLLAMA_HOST = option('--base-url', 'http://127.0.0.1:11434');
} else if (provider === 'lmstudio') {
  const baseUrl = option('--base-url', 'http://127.0.0.1:1234').replace(/\/+$/, '');
  env.GROK_BASE_URL = baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`;
  env.LM_STUDIO_BASE_URL = env.GROK_BASE_URL;
} else {
  if (!process.env.OPENROUTER_API_KEY) throw new Error('Export OPENROUTER_API_KEY in memory first');
  env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
  env.GROK_BASE_URL = 'https://openrouter.ai/api/v1';
}
let pilotConfig = null;
if (pilotConfigSource) {
  env.CODEBUDDY_CONFIG = join(home, 'pilot-config.toml');
  copyFileSync(resolve(pilotConfigSource), env.CODEBUDDY_CONFIG);
  pilotConfig = { source: resolve(pilotConfigSource), path: env.CODEBUDDY_CONFIG,
    sha256: createHash('sha256').update(readFileSync(env.CODEBUDDY_CONFIG)).digest('hex') };
}
const children = [];
const launch = (exe, argv, name, childEnv = env, cwd = repo) => {
  const child = spawn(exe, argv, { cwd, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = createWriteStream(join(out, `${name}.log`));
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  child.on('close', () => log.end());
  children.push(child);
  return child;
};
let busPid;
let temporaryRuntime;
let temporarySession;
let socket;
let recoverApplication;
const recoveries = [];
let seq = 0;
const pending = new Map();
async function cdp(method, params = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Cowork observation connection closed');
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 15000);
    pending.set(id, message => { clearTimeout(timer); if (message.error) reject(new Error(message.error.message)); else resolve(message.result); });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result.value;
}
async function capture(stem) {
  const screen = () => execFileSync('import', ['-window', 'root', join(out, `${stem}.png`)], { env, timeout: 15000 });
  if (option('--avalonia', '')) { screen(); return null; }
  return captureDesktopEvidence({
    screen,
    state: () => evaluate(`(async()=>({url:location.href,title:document.title,text:document.body.innerText, lang:document.documentElement.lang, theme:document.documentElement.className, configuredTheme:(await window.electronAPI.config.get()).theme, storedLanguage:localStorage.getItem('i18nextLng'), sessions:(await window.electronAPI.invoke({type:'session.list',payload:{}})).map(s=>({id:s.id,title:s.title})), renderedMessageIds:[...document.querySelectorAll('[id^=message-]')].map(el=>el.id), fields:[...document.querySelectorAll('textarea,input,select')].map(el=>({tag:el.tagName,type:el.type,value:el.value,checked:el.checked,placeholder:el.placeholder}))}))()`),
    save: observation => writeFileSync(join(out, `${stem}.json`), JSON.stringify(observation, null, 2)),
  });
}
function toolProofsSince(start) {
  const runs = join(home, '.codebuddy/runs');
  if (!existsSync(runs)) return [];
  return readdirSync(runs, { recursive: true })
    .filter(name => name.endsWith('.computer-control.json'))
    .flatMap(name => {
      try {
        const proof = JSON.parse(readFileSync(join(runs, name), 'utf8'));
        if (Date.parse(proof.generatedAt) < start) return [];
        return [{ generatedAt: proof.generatedAt, command: proof.command, result: proof.result, audit: proof.audit }];
      } catch { return []; }
    }).sort((a, b) => a.generatedAt.localeCompare(b.generatedAt));
}
function preserveObservations(start, stem) {
  const screenshots = join(home, 'work/.codebuddy/screenshots');
  if (!existsSync(screenshots)) return;
  const evidenceDir = join(out, `${stem}-observations`); mkdirSync(evidenceDir, { recursive: true });
  for (const file of readdirSync(screenshots)) {
    const source = join(screenshots, file);
    if (statSync(source).isFile() && statSync(source).mtimeMs >= start) copyFileSync(source, join(evidenceDir, file));
  }
}
const results = [];
const replies = new ReplyLedger();
async function sampleReplies(episode) {
  try {
    const snapshot = await evaluate(`(${readReplySnapshot.toString()})()`);
    replies.observe(snapshot, episode);
    if (episode) appendFileSync(join(out, `${episode}-reply-samples.ndjson`), JSON.stringify(snapshot) + '\n');
  } catch (error) {
    replies.recordError(episode, error);
    if (!episode) throw error; // No run with a broken initial observer.
  }
}
let interrupted = false;
process.on('SIGINT', () => { interrupted = true; void stopOwnedProcesses(children); });
process.on('SIGTERM', () => { interrupted = true; void stopOwnedProcesses(children); });
try {
  // Chromium's singleton uses a Unix socket (108-byte path limit on Linux).
  // Deep isolated HOME paths must not also become its temporary socket root.
  temporarySession = mkdtempSync('/dev/shm/cb-cu-');
  env.TMPDIR = join(temporarySession, 'tmp');
  env.XDG_RUNTIME_DIR = join(temporarySession, 'runtime');
  for (const dir of [env.TMPDIR, env.XDG_RUNTIME_DIR]) mkdirSync(dir, { mode: 0o700 });
  if (provider === 'ollama') {
    const tags = await (await fetch(`${env.OLLAMA_HOST}/api/tags`)).json();
    writeFileSync(join(out, 'model-identity.json'), JSON.stringify(tags.models?.find(entry => entry.name === model) ?? { model, identityUnavailable: true }, null, 2));
  } else if (provider === 'lmstudio') {
    const models = await (await fetch(`${env.GROK_BASE_URL}/models`)).json();
    writeFileSync(join(out, 'model-identity.json'), JSON.stringify(models.data?.find(entry => entry.id === model) ?? { model, identityUnavailable: true }, null, 2));
  }
  if (!option('--avalonia', '')) {
    await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', () => probe.close(resolve));
    });
  }
  const bus = execFileSync('dbus-daemon', ['--session', '--fork', '--print-address=1', '--print-pid=1'], { env, encoding: 'utf8' }).trim().split('\n');
  env.DBUS_SESSION_BUS_ADDRESS = bus[0]; busPid = Number(bus[1]);
  execFileSync('gsettings', ['set', 'org.gnome.desktop.interface', 'toolkit-accessibility', 'true'], { env });
  const xvfb = launch('Xvfb', [display, '-screen', '0', '1440x900x24', '-nolisten', 'tcp', '-noreset'], 'xvfb');
  await waitForOwnedProcessReady(xvfb, () => {
    try {
      execFileSync('xdpyinfo', ['-display', display], { env, stdio: 'ignore', timeout: 1000 });
      return true;
    } catch { return false; }
  });
  const fixture = option('--avalonia', '');
  if (fixture) {
    const dotnet = option('--dotnet', 'dotnet');
    const appEnv = { ...env, DOTNET_CLI_HOME: home, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
    delete appEnv.OPENROUTER_API_KEY;
    const avalonia = launch(dotnet, [resolve(fixture)], 'avalonia', appEnv, join(home, 'work'));
    await delay(8000);
    const identity = execFileSync(join(repo, 'node_modules/.bin/tsx'), [join(repo, 'scripts/qa/focus-desktop-fixture.ts'), String(avalonia.pid)], { env, encoding: 'utf8', timeout: 20000 });
    writeFileSync(join(out, 'fixture-identity.json'), identity);
  } else {
    const electronEnv = { ...env, NODE_ENV: 'production', CODEBUDDY_ENGINE_PATH: join(repo, 'dist') };
    if (process.env.CHROME_DEVEL_SANDBOX) electronEnv.CHROME_DEVEL_SANDBOX = process.env.CHROME_DEVEL_SANDBOX;
    // The app under test always uses local Ollama, independently of the pilot.
    delete electronEnv.OPENROUTER_API_KEY;
    delete electronEnv.CODEBUDDY_CONFIG;
    delete electronEnv.LM_STUDIO_BASE_URL;
    electronEnv.CODEBUDDY_PROVIDER = 'ollama'; electronEnv.OLLAMA_HOST = coworkBaseUrl;
    electronEnv.GROK_MODEL = 'qwen3.5-4b-ctx32k:latest'; delete electronEnv.GROK_BASE_URL;
    let electronPath = option('--electron', join(repo, 'cowork/node_modules/electron/dist/electron'));
    const helper = option('--sandbox-helper', '');
    if (helper) {
      const st = statSync(helper);
      if (st.uid !== 0 || (st.mode & 0o4755) !== 0o4755) throw new Error('Sandbox helper must already be root-owned and setuid');
      const qa = join(repo, '_qa'); mkdirSync(qa, { recursive: true });
      temporaryRuntime = mkdtempSync(join(qa, 'electron-computer-use-'));
      const runtime = dirname(electronPath);
      for (const name of readdirSync(runtime)) {
        const dest = join(temporaryRuntime, name);
        if (name === 'electron') copyFileSync(join(runtime, name), dest);
        else symlinkSync(name === 'chrome-sandbox' ? resolve(helper) : resolve(runtime, name), dest);
      }
      electronPath = join(temporaryRuntime, 'electron');
    }
    const electronArgs = [
      '--force-renderer-accessibility',
      ...(args.includes('--electron-logging') ? ['--enable-logging=stderr', '--v=1'] : []),
      '--disable-gpu', `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
      join(repo, 'cowork/dist-electron/main/index.js'),
    ];
    let electron = launch(electronPath, electronArgs, 'cowork-setup', electronEnv, join(home, 'work'));
    const attach = async () => {
    let page;
    for (let attempt = 0; attempt < 90 && !interrupted; attempt++) {
      if (electron.exitCode !== null || electron.signalCode !== null) throw new Error('Electron exited; inspect cowork.log');
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(p => p.type === 'page'); } catch { /* Startup not ready yet. */ }
      if (page) break;
      await delay(1000);
    }
    if (!page) throw new Error('Cowork did not expose its observation endpoint');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    socket.onmessage = event => { const message = JSON.parse(event.data); const reply = pending.get(message.id); if (reply) { pending.delete(message.id); reply(message); } };
    socket.onclose = () => {
      for (const reply of pending.values()) reply({ error: { message: 'Cowork observation connection closed' } });
      pending.clear();
    };
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await evaluate('!!window.electronAPI?.config')) break;
      await delay(500);
    }
    };
    await attach();
    // Fixture setup, never counted as a successful computer-use action.
    const coworkProfile = { apiKey: '', baseUrl: coworkBaseUrl, model: 'qwen3.5-4b-ctx32k:latest' };
    const coworkConfig = { ...coworkProfile, provider: 'ollama', activeProfileKey: 'ollama', isConfigured: true,
      onboardingCompleted: true, theme: 'light', profiles: { ollama: coworkProfile } };
    await evaluate(`window.electronAPI.config.save(${JSON.stringify(coworkConfig)})`);
    await evaluate(`localStorage.setItem('i18nextLng','fr'); localStorage.setItem('cowork.tourSeen','1'); true`);
    // Restart the app after preparation: i18n and the tour latch are read at
    // mount. No renderer reload (Cowork intercepts it as an external URL).
    socket.close(); socket = undefined;
    await stop(electron);
    await delay(1000);
    electron = launch(electronPath, electronArgs, 'cowork', electronEnv, join(home, 'work'));
    await attach();
    await delay(2500);
    recoverApplication = beforeCase => recoverDesktopApplication({
      running: () => electron.exitCode === null && electron.signalCode === null,
      probe: () => evaluate('document.title'),
      stop: async () => { socket?.close(); socket = undefined; await stop(electron); },
      start: async () => { electron = launch(electronPath, electronArgs, `cowork-recovery-${beforeCase}`, electronEnv, join(home, 'work')); },
      attach: async () => { await attach(); await delay(2500); },
      observe: async () => { await evaluate(`(${installReplyObserver.toString()})()`); await sampleReplies(null); },
      record: record => {
        if (!recoveries.includes(record)) recoveries.push(record);
        writeFileSync(join(out, 'recoveries.json'), JSON.stringify(recoveries, null, 2));
      },
    }, beforeCase);
  }
  const harnessRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(out, 'manifest.json'), JSON.stringify({ revision: harnessRevision, harnessRevision, pilot: pilotProvenance(pilotRoot), dirty: !!execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), display, provider, model, pilotConfig, pilotBaseUrl: env.OLLAMA_HOST ?? env.GROK_BASE_URL, coworkBaseUrl: fixture ? null : coworkBaseUrl, home, pilotRoot, observed: args.includes('--observed'), desktopModelProfile: args.includes('--desktop-model-profile'), replyRequirement: !fixture, replyTimeout, deterministicCaseScript: option('--case-script', null), recoveryPolicy: 'Capture loss fails the current case; restore the same application/profile only between cases and log the recovery.', cases, setup: fixture ? 'Existing Avalonia fixture; no injected model answers' : 'Local Ollama config via preload before cases; CDP observation only during cases' }, null, 2));
  if (!fixture) {
    await evaluate(`(${installReplyObserver.toString()})()`);
    await sampleReplies(null);
  }
  if (option('--probe-script', '')) {
    await capture('probe-before');
    const start = Date.now();
    const probe = launch(join(repo, 'node_modules/.bin/tsx'), [resolve(option('--probe-script'))], 'probe', env, join(home, 'work'));
    const deadline = setTimeout(() => void stop(probe), timeout);
    let probing = !fixture;
    const probePoll = (async () => {
      while (probing && !interrupted) { await sampleReplies('probe'); await delay(1000); }
    })();
    const code = await new Promise(resolve => probe.once('close', resolve));
    clearTimeout(deadline);
    probing = false;
    await probePoll;
    if (!interrupted) {
      if (!fixture) {
        await sampleReplies('probe');
        const replyDeadline = Date.now() + replyTimeout;
        while (!interrupted && replies.report('probe').sent > replies.report('probe').answered && Date.now() < replyDeadline) {
          await delay(1000);
          await sampleReplies('probe');
        }
        writeFileSync(join(out, 'probe-reply-check.json'), JSON.stringify(replies.report('probe'), null, 2));
      }
      if (!interrupted) {
        await capture('probe-after');
        preserveObservations(start, 'probe');
        writeFileSync(join(out, 'probe-tools.json'), JSON.stringify(toolProofsSince(start), null, 2));
        if (code !== 0) throw new Error('Deterministic probe failed; inspect probe.log.');
      }
    }
  }
  for (let i = 0; i < cases.length && !interrupted; i++) {
    if (only.length && !only.includes(i + 1)) continue;
    const id = String(i + 1).padStart(2, '0');
    await recoverApplication?.(id);
    const initialState = await capture(`${id}-before`);
    if (initialState?.windowAvailable === false) throw new Error('Application unavailable before case after recovery.');
    const prompt = `Tu pilotes réellement ${fixture ? 'une application Avalonia' : 'Cowork (aussi nommé Code Buddy Studio)'} sur un bureau de test isolé. Utilise uniquement computer_control et gui_control. Commence par observer l'écran. Ne consulte ni fichiers ni navigateur externe. Effectue cette consigne par l'interface, puis vérifie l'écran final et rapporte honnêtement réussi, partiel ou échec. Une action réussie ne prouve pas son résultat. Après chaque message envoyé dans Cowork, vérifie qu'une vraie réponse assistant non vide apparaît ; sinon le cas est en échec, même si la consigne demande seulement l'envoi. N'invente aucun texte invisible. Consigne : ${cases[i]}`;
    const argv = option('--case-script', '') ? [resolve(option('--case-script')), String(i + 1)] : [join(repo, 'scripts/qa/computer-use-pilot.mjs'), pilotRoot, '-p', prompt, '--output-format', 'stream-json', '--enabled-tools', 'computer_control,gui_control', '--permission-mode', 'acceptEdits', '--max-tool-rounds', '12', '--max-price', '1'];
    writeFileSync(join(out, `${id}-command.json`), JSON.stringify({ executable: join(repo, 'node_modules/.bin/tsx'), argv }, null, 2));
    const start = Date.now();
    console.log(`START ${id}: ${cases[i]}`);
    let polling = !fixture;
    let answered = 0;
    const replyPoll = (async () => {
      while (polling && !interrupted) {
        await sampleReplies(id);
        const check = replies.report(id);
        if (check.answered > answered) {
          answered = check.answered;
          try { await capture(`${id}-reply-${answered}`); }
          catch (error) { replies.recordError(id, error); }
        }
        await delay(1000);
      }
    })();
    const buddyEnv = { ...env, ...(args.includes('--observed') ? { CODEBUDDY_COMPUTER_OBSERVED: 'true' } : {}),
      ...(args.includes('--desktop-model-profile') ? { CODEBUDDY_QA_DESKTOP_MODEL_PROFILE: 'true', CODEBUDDY_QA_MODEL_PROFILE_TRACE: join(out, `${id}-model-profile.json`) } : {}),
      NODE_OPTIONS: `--import=${join(repo, 'scripts/qa/desktop-vision-trace.mjs')}`, CODEBUDDY_QA_INPUT_TRACE: join(out, `${id}-inputs.ndjson`), CODEBUDDY_QA_VISION_TRACE: join(out, `${id}-requests.ndjson`), CODEBUDDY_QA_VISION_IMAGES: '1' };
    const buddy = launch(join(repo, 'node_modules/.bin/tsx'), argv, `${id}-buddy`, buddyEnv, join(home, 'work'));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void stop(buddy); }, timeout);
    const exit = await new Promise(resolve => buddy.once('close', (code, signal) => resolve({ code, signal })));
    clearTimeout(timer);
    polling = false;
    await replyPoll;
    if (!fixture && !interrupted) await sampleReplies(id);
    const replyDeadline = Date.now() + replyTimeout;
    while (!fixture && !interrupted && replies.report(id).sent > replies.report(id).answered && Date.now() < replyDeadline) {
      await delay(1000);
      await sampleReplies(id);
    }
    if (interrupted) break;
    await delay(1000);
    const finalState = await capture(`${id}-after`);
    writeFileSync(join(out, `${id}-tools.json`), JSON.stringify(toolProofsSince(start), null, 2));
    // Preserve complete observations, not the audit's deliberately truncated
    // base64/element arrays. Only files created in this run's isolated cwd.
    preserveObservations(start, id);

    if (!fixture) await sampleReplies(id);
    const replyCheck = fixture ? null : replies.report(id);
    if (replyCheck) writeFileSync(join(out, `${id}-reply-check.json`), JSON.stringify(replyCheck, null, 2));
    const entry = { id, instruction: cases[i], durationSeconds: (Date.now() - start) / 1000, ...exit, timedOut, replyCheck, observerError: finalState?.observationError ?? null, verdict: finalState?.windowAvailable === false ? 'Échec : application fermée ou observation indisponible' : replyCheck?.status === 'failed' ? 'Échec : réponse Cowork absente ou non vérifiée' : 'À examiner sur captures et traces' };
    results.push(entry);
    writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
    console.log(`DONE ${id}: ${JSON.stringify(entry)}`);
  }
} finally {
  socket?.close();
  await stopOwnedProcesses(children);
  if (busPid) { try { process.kill(busPid, 'SIGTERM'); } catch { /* Already exited. */ } }
  // DBus activation may detach helpers from the Electron process group. Only
  // processes bearing this invocation's unguessable marker belong to this run.
  if (process.platform === 'linux') {
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      try {
        const variables = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        if (variables.includes(`CODEBUDDY_QA_OWNER=${owner}`)) process.kill(Number(pid), 'SIGTERM');
      } catch { /* Process exited or is not readable. */ }
    }
  }
  if (temporaryRuntime) rmSync(temporaryRuntime, { recursive: true, force: true });
  if (temporarySession) rmSync(temporarySession, { recursive: true, force: true });
  writeFileSync(join(out, 'cleanup.json'), JSON.stringify({ children: children.map(p => ({ pid: p.pid, exitCode: p.exitCode, signal: p.signalCode })), busPid, interrupted }, null, 2));
}
// Exit 0 would falsely imply a user outcome. The fleet must review the evidence.
process.exitCode = interrupted ? 130 : 2;
