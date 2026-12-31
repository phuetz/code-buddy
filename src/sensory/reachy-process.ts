import { checkAutomaticNetwork, checkRequestAddress } from '../providers/model-egress.js';
/** Processus voisin : la conversation reste dans l'application Python amont. */
import { spawn } from 'node:child_process';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import defaults from '../config/data/voice-reachy.json' with { type: 'json' };
import { logger } from '../utils/logger.js';
import { getShutdownManager, isShuttingDown } from '../utils/graceful-shutdown.js';

const absolutePath = z.string().min(1).refine(isAbsolute, 'Chemin absolu requis');
const localUrl = (protocol: string) => z.string().url().refine((value) => {
  const url = new URL(value);
  return url.protocol === protocol && url.hostname === '127.0.0.1'
    && !url.username && !url.password && !url.hash;
}, 'URL en 127.0.0.1 exclusivement');

const engineSchema = z.enum(['local', 'hosted']);
const audioModeSchema = z.enum(['virtual', 'devices']);
const nodeName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/)
  .refine((name) => name !== 'default' && !/^\d+$/.test(name), 'Nom explicite de nœud PipeWire requis');
const reachyOptionsSchema = z.object({
  engine: engineSchema.default(engineSchema.parse(defaults.engine)),
  audioMode: audioModeSchema.default(audioModeSchema.parse(defaults.audioMode)),
  python: absolutePath,
  stateDir: absolutePath,
  realtimeUrl: localUrl('ws:').optional(),
  inputNode: nodeName,
  outputNode: nodeName,
  tools: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/)).default(defaults.tools),
  // « auto » seulement pour un moteur qui refuse toute langue de session explicite.
  transcriptionLanguage: z.string().regex(/^(?:auto|[a-z]{2})$/).default(defaults.transcriptionLanguage),
}).strict();

export const reachyConfigSchema = reachyOptionsSchema.superRefine((config, ctx) => {
  if (config.engine === 'local' && !config.realtimeUrl) {
    ctx.addIssue({ code: 'custom', path: ['realtimeUrl'], message: 'URL du moteur local requise' });
  }
  if (config.audioMode === 'virtual') {
    if (!/^cb-voice-bench-[a-f0-9]+-mic$/.test(config.inputNode)) {
      ctx.addIssue({ code: 'custom', path: ['inputNode'], message: 'Source virtuelle requise' });
    }
    if (!/^cb-voice-bench-[a-f0-9]+-out$/.test(config.outputNode)) {
      ctx.addIssue({ code: 'custom', path: ['outputNode'], message: 'Sortie virtuelle requise' });
    }
  }
});

export async function startReachyProcess(buddyUrl: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  if (process.env.CODEBUDDY_VOICE_REACHY !== 'true') return async () => {};
  if (process.platform !== 'linux') throw new Error('Reachy PC : Linux/PipeWire requis');
  localUrl('http:').parse(buddyUrl);
  const configPath = process.env.CODEBUDDY_VOICE_REACHY_CONFIG;
  if (!configPath) throw new Error('CODEBUDDY_VOICE_REACHY_CONFIG requis');
  const raw: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  const options = reachyOptionsSchema.parse(raw);
  const config = reachyConfigSchema.parse({
    ...options,
    engine: process.env.CODEBUDDY_VOICE_REACHY_ENGINE ?? options.engine,
    realtimeUrl: process.env.CODEBUDDY_VOICE_REACHY_URL || options.realtimeUrl,
  });
  if (config.engine === 'hosted') checkAutomaticNetwork('hosted Reachy');
  else checkRequestAddress(config.realtimeUrl!);
  checkRequestAddress(buddyUrl);
  const hostedToken = config.engine === 'hosted'
    ? process.env.CODEBUDDY_VOICE_REACHY_HF_TOKEN?.trim()
    : undefined;
  if (config.engine === 'hosted' && !hostedToken) {
    throw new Error('CODEBUDDY_VOICE_REACHY_HF_TOKEN requis pour le moteur hébergé');
  }
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  const runDir = await mkdtemp(join(config.stateDir, 'reachy-'));
  let stop: (() => Promise<void>) | undefined;
  try {
    const { PersonaManager } = await import('../personas/persona-manager.js');
    const personas = new PersonaManager({ customPersonasDir: join(runDir, 'personas'), persistActivePersona: false });
    await personas.ready();
    const prompt = personas.getPersona('lisa')?.spokenPrompt;
    if (!prompt) throw new Error('Prompt vocal Lisa absent');
    const childConfig = join(runDir, 'config.json');
    await writeFile(childConfig, JSON.stringify({ ...config, buddyUrl, prompt, runDir }), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'PIPEWIRE_REMOTE']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    env.HOME = join(runDir, 'home');
    env.TMPDIR = join(runDir, 'tmp');
    for (const dir of [env.HOME, env.TMPDIR]) await mkdir(dir, { mode: 0o700 });
    env.CODEBUDDY_REACHY_CONFIG = childConfig;
    if (hostedToken) env.HF_TOKEN = hostedToken;
    // Un jeton de service dédié peut être fourni ; aucune identité utilisateur héritée.
    if (process.env.CODEBUDDY_VOICE_REACHY_TOKEN) env.CODEBUDDY_VOICE_REACHY_TOKEN = process.env.CODEBUDDY_VOICE_REACHY_TOKEN;
    const entry = fileURLToPath(new URL('../../scripts/reachy/run.py', import.meta.url));
    const launch = () => {
      if (config.engine === 'hosted') checkAutomaticNetwork('hosted Reachy');
      if (config.engine !== 'hosted') checkRequestAddress(config.realtimeUrl!);
      return spawn(config.python, [entry], { cwd: runDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    const admission = process.env.CODEBUDDY_ROBOT_GPU_BUDGET === 'true'
      ? (await import('./robot-gpu-admission.js')).getRobotGpuAdmission()
      : undefined;
    const child = admission
      ? await admission.start({ client: 'voice', reservationMiB: admission.reachyReservationMiB, signal }, uuid => {
        if (isShuttingDown()) throw new Error('Reachy : arrêt en cours');
        env.CUDA_VISIBLE_DEVICES = uuid;
        return launch();
      })
      : launch();
    logger.info('Processus Reachy créé', { pid: child.pid });
    const shutdownName = `reachy-${child.pid ?? runDir}`;
    let stopped = false;
    let stopPromise: Promise<void> | undefined;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    stop = () => {
      if (stopPromise) return stopPromise;
      stopped = true;
      if (!isShuttingDown()) getShutdownManager().unregisterHandler(shutdownName);
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') logger.warn('Arrêt Reachy incomplet', { error });
          }
        }
      }, 5000);
      stopPromise = (async () => {
        try { await closed; } finally { clearTimeout(timer); await rm(runDir, { recursive: true, force: true }); }
      })();
      return stopPromise;
    };
    getShutdownManager().registerHandler({ name: shutdownName, priority: 110, handler: stop });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Reachy : capture PC non démarrée dans les 30 secondes')), 30000);
      let pending = '';
      child.stdout.on('data', (chunk: Buffer) => {
        pending = (pending + chunk.toString()).slice(-4096);
        if (pending.includes('CODEBUDDY_REACHY_READY\n')) { clearTimeout(timer); resolve(); }
      });
      child.stderr.on('data', (chunk: Buffer) => logger.info(`[reachy] ${chunk.toString().trim()}`));
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        if (!stopped) logger.warn('Processus Reachy arrêté', { code, signal });
        reject(new Error(`Reachy arrêté avant disponibilité : ${code ?? signal}`));
      });
    });
    logger.info('Reachy : capture PC démarrée ; moteur Realtime indépendant');
    return stop;
  } catch (error) {
    if (stop) await stop();
    else await rm(runDir, { recursive: true, force: true });
    throw error;
  }
}
