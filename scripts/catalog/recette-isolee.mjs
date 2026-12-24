#!/usr/bin/env node
// Recette isolée d'une preuve du catalogue.
//
// Lance UNE commande dans un environnement reconstruit (pas hérité) et dans un
// bac à sable bwrap : espace réseau propre (aucune interface de l'hôte, aucun
// port loopback de l'hôte), racine en lecture seule, seul le dossier de recette
// (et chaque --ecriture) inscriptible, /run et /tmp vides (ni socket Docker, ni
// bus D-Bus, ni systemd), /dev neuf (/dev/shm vide) : les fichiers lus par la
// commande doivent être ailleurs, ou dans le dossier de recette. HOME et TMPDIR sont dans le dossier de recette, le
// plafond Git est sur son parent, sans configuration Git globale ou système.
// Le seul service joignable est celui choisi en loopback : un pont le relaie par
// une socket Unix vers le même port dans le bac à sable. La sortie est conservée
// avec son SHA-256, et chaque effet attendu (--expect) doit y figurer littéralement.
//
// Port bas (moins de 1024, par exemple http://127.0.0.1:80 ou https://127.0.0.1:443) :
// seul l'uid 0 du bac à sable peut l'écouter. Le pont y tourne alors avec deux
// capacités limitées à cet espace (CAP_NET_BIND_SERVICE pour écouter,
// CAP_SETFCAP pour créer l'espace imbriqué), puis lance la commande dans un
// second bwrap imbriqué, sous l'uid de l'opérateur, sans aucune capacité, avec
// les mêmes montages.
//
// Dans tous les modes (none, port haut, port bas), un shell témoin écrit
// « commande » sur le descripteur 3 juste avant d'exécuter la commande. Sans ce
// témoin (espace de noms impossible, ENOSPC, pont qui n'écoute pas, montage
// imbriqué refusé), la recette s'arrête avec le code 4, affiche l'erreur du bac à
// sable et n'écrit aucune trace : la commande n'a pas été exécutée.
//
// Usage :
//   node scripts/catalog/recette-isolee.mjs --dir <recette> --service <http://127.0.0.1:port|none> \
//     [--expect <extrait>]... [--trace <fichier>] [--ecriture <chemin>]... -- <commande> [arguments...]
// Code de sortie : celui de la commande, 3 si un effet attendu manque, 2 si la recette est mal formée,
// 4 si le bac à sable n'a pas lancé la commande (Linux et bwrap requis, un espace de noms disponible, et pour
// un port bas un espace utilisateur imbriqué) ; aucune trace n'est alors écrite.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function fail(message, code = 2) {
  process.stderr.write(`recette-isolee : ${message}\n`);
  process.exit(code);
}

const argv = process.argv.slice(2);

// Témoin de lancement : le shell écrit « commande » sur le descripteur 3, le ferme, puis exécute la commande.
const WITNESS = ['/bin/sh', '-c', 'printf commande >&3 && exec 3>&- && exec "$@"', 'recette-isolee'];

// Uid et gid de la commande lancée derrière un port bas : ceux de l'opérateur, jamais 0.
const commandIds = () => ({ uid: process.getuid?.() || 65534, gid: process.getgid?.() || 65534 });

// Arguments du bwrap imbriqué (port bas) : mêmes montages que le bac à sable, uid de l'opérateur, aucune capacité.
function droppedSandbox(drop) {
  return [
    '--unshare-user', '--uid', String(drop.uid), '--gid', String(drop.gid), '--cap-drop', 'ALL',
    '--die-with-parent', '--unshare-pid',
    '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--proc', '/proc', '--bind', '/run', '/run', '--bind', '/tmp', '/tmp',
    ...drop.binds.flatMap((item) => ['--bind', item, item]),
    '--chdir', drop.chdir, '--',
    ...WITNESS,
  ];
}

// Mode interne, dans le bac à sable : écoute le port choisi en loopback, relaie
// vers la socket Unix du pont, puis lance la commande derrière le shell témoin
// (dans un bwrap imbriqué sans capacité quand --abaisser est donné) et relaie
// son témoin sur le descripteur 3 de la recette.
if (argv[0] === '--pont-interne') {
  const [, socket, host, port, ...rest] = argv;
  let drop = null;
  if (rest[0] === '--abaisser') {
    try { drop = JSON.parse(rest[1] ?? ''); } catch { fail('pont interne mal formé'); }
    rest.splice(0, 2);
  }
  const [separator, command, ...args] = rest;
  if (separator !== '--' || !command) fail('pont interne mal formé');
  // Relais vers la recette ; lancé à la main, sans descripteur 3, le pont n'a rien à relayer.
  const relay = (text) => { try { writeSync(3, text); } catch { /* pas de recette à l'écoute */ } };
  // Port bas : le bac à sable avec uid 0 est monté et le pont a démarré.
  if (drop) relay('pont');
  const server = net.createServer((client) => {
    const upstream = net.connect(socket);
    client.pipe(upstream).pipe(client);
    const close = () => { client.destroy(); upstream.destroy(); };
    client.on('error', close);
    upstream.on('error', close);
  });
  server.on('error', (error) => fail(`pont interne : ${error.message}`, drop ? 4 : 2));
  server.listen(Number(port), host, () => {
    // Sans le témoin du shell, la commande n'a pas été lancée.
    const [file, ...rest] = drop ? ['bwrap', ...droppedSandbox(drop), command, ...args] : [...WITNESS, command, ...args];
    const child = spawn(file, rest, { stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
    let launched = false;
    child.stdio[3].on('data', (chunk) => {
      if (!launched && String(chunk).includes('commande')) { launched = true; relay('commande'); }
    });
    child.on('error', (error) => fail(`${drop ? 'bac à sable imbriqué' : 'pont interne'} : ${error.message}, commande non exécutée`, 4));
    child.on('close', (code, signal) => {
      server.close();
      if (!launched) fail(`${drop ? 'bac à sable imbriqué impossible pour le port bas' : 'pont interne'} : commande non exécutée`, 4);
      process.exit(code ?? (signal ? 128 : 2));
    });
  });
} else {
  await main();
}

async function main() {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) fail('commande absente après --');
  const options = { expect: [], ecriture: [] };
  for (let i = 0; i < separator; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined || i + 1 >= separator) fail(`valeur absente pour ${key}`);
    if (key === '--dir') options.dir = value;
    else if (key === '--service') options.service = value;
    else if (key === '--expect') options.expect.push(value);
    else if (key === '--trace') options.trace = value;
    else if (key === '--ecriture') options.ecriture.push(value);
    else fail(`option inconnue ${key}`);
    i++;
  }
  if (!options.dir) fail('--dir est obligatoire');
  if (!options.service) fail('--service est obligatoire (une adresse loopback, ou none)');
  let service = null;
  if (options.service !== 'none') {
    let url;
    try { url = new URL(options.service); } catch { fail(`service invalide : ${options.service}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(`protocole refusé (http ou https seulement) : ${options.service}`);
    // URL efface le port par défaut (80, 443) : le port explicite est lu dans le texte, sans identifiants.
    const written = /^[a-z][a-z0-9+.-]*:\/\/(?:\[[^\]/?#@]*\]|[^/:?#@[\]]*):(\d{1,5})(?:[/?#]|$)/i.exec(options.service)?.[1];
    const port = written === undefined ? 0 : Number(written);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || port < 1 || port > 65535) {
      fail(`service hors loopback ou sans port explicite : ${options.service}`);
    }
    const host = url.hostname === '[::1]' ? '::1' : '127.0.0.1';
    service = { url: `${url.protocol}//${url.hostname === 'localhost' ? '127.0.0.1' : url.hostname}:${port}`, host, port: String(port) };
  }
  // Un port bas ne s'écoute que sous l'uid 0 du bac à sable : la commande passe alors dans un bwrap imbriqué.
  const lowPort = service !== null && Number(service.port) < 1024;

  const bwrap = process.platform === 'linux' ? spawnSync('bwrap', ['--version'], { encoding: 'utf8' }) : null;
  if (!bwrap || bwrap.status !== 0) fail('bac à sable réseau indisponible : Linux et bwrap sont requis, aucune exécution sans isolement', 4);

  mkdirSync(options.dir, { recursive: true });
  const dir = realpathSync(options.dir);
  for (const sub of ['home', 'tmp', 'run']) mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
  const writable = options.ecriture.map((item) => { mkdirSync(item, { recursive: true }); return realpathSync(item); });
  // Même règle que gitNullDevice() (src/utils/git-safety.ts) : Git refuse le device nul de Node sous Windows.
  const gitNullDevice = () => (process.platform === 'win32' ? 'NUL' : '/dev/null');

  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: path.join(dir, 'home'),
    TMPDIR: path.join(dir, 'tmp'),
    XDG_RUNTIME_DIR: path.join(dir, 'run'),
    XDG_CONFIG_HOME: path.join(dir, 'home', '.config'),
    GIT_CEILING_DIRECTORIES: path.dirname(dir),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitNullDevice(),
    DOCKER_HOST: `unix://${path.join(dir, 'run', 'docker-absent.sock')}`,
    // Sans service choisi, une adresse fermée remplace l'Ollama de l'hôte par défaut.
    OLLAMA_HOST: service?.url ?? 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost,::1',
    CODEBUDDY_RECETTE_ISOLEE: '1',
  };
  if (service) env.OPENAI_BASE_URL = `${service.url}/v1`;

  // Pont côté hôte : une socket Unix courte, montée dans le bac à sable, relaie vers le seul service choisi.
  let bridge = null;
  let bridgeDir = null;
  const innerSocket = '/run/recette-service.sock';
  if (service) {
    bridgeDir = mkdtempSync(path.join(existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'recette-pont-'));
    const socket = path.join(bridgeDir, 's');
    bridge = net.createServer((client) => {
      const upstream = net.connect(Number(service.port), service.host);
      client.pipe(upstream).pipe(client);
      const close = () => { client.destroy(); upstream.destroy(); };
      client.on('error', close);
      upstream.on('error', close);
    });
    await new Promise((resolve, reject) => { bridge.once('error', reject); bridge.listen(socket, resolve); });
    bridge.socketPath = socket;
  }

  const [command, ...args] = argv.slice(separator + 1);
  const drop = lowPort ? { ...commandIds(), binds: [dir, ...writable], chdir: dir } : null;
  const sandbox = [
    ...(lowPort ? ['--unshare-user', '--uid', '0', '--gid', '0', '--cap-add', 'CAP_NET_BIND_SERVICE', '--cap-add', 'CAP_SETFCAP'] : []),
    '--die-with-parent', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/run', '--tmpfs', '/tmp',
    '--bind', dir, dir,
    ...writable.flatMap((item) => ['--bind', item, item]),
    ...(bridge ? ['--bind', bridge.socketPath, innerSocket] : []),
    '--chdir', dir, '--',
  ];
  const inner = bridge
    ? [process.execPath, fileURLToPath(import.meta.url), '--pont-interne', innerSocket, service.host, service.port,
      ...(drop ? ['--abaisser', JSON.stringify(drop)] : []), '--', command, ...args]
    : [...WITNESS, command, ...args];
  const started = new Date().toISOString();
  // Le shell témoin (relayé par le pont avec un service) écrit « commande » sur le descripteur 3 juste avant d'exécuter la commande.
  let witness = '';
  const run = await new Promise((resolve) => {
    const child = spawn('bwrap', [...sandbox, ...inner], { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.stdio[3].on('data', (chunk) => { witness += String(chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10 * 60 * 1000);
    child.on('error', (error) => { clearTimeout(timer); resolve({ status: null, signal: null, error, stdout: '', stderr: '' }); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, error: null, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
  if (bridge) {
    bridge.close();
    rmSync(bridgeDir, { recursive: true, force: true });
  }
  // Sans témoin, le bac à sable (ou le pont) n'a pas lancé la commande : ni effet ni trace à juger.
  if (!witness.includes('commande')) {
    if (run.stderr) process.stderr.write(run.stderr.endsWith('\n') ? run.stderr : `${run.stderr}\n`);
    const where = !lowPort ? 'bac à sable' : witness.includes('pont')
      ? `port bas ${service.port} : bac à sable imbriqué sans capacité` : `port bas ${service.port} : bac à sable avec uid 0 et CAP_NET_BIND_SERVICE`;
    fail(`${where} indisponible${run.error ? ` (${run.error.message})` : ''}, commande non exécutée`, 4);
  }

  const stdout = run.stdout;
  const flat = stdout.replace(/\s+/g, ' ');
  const missing = options.expect.filter((excerpt) => !flat.includes(excerpt.replace(/\s+/g, ' ').trim()));
  const digest = createHash('sha256').update(stdout).digest('hex');
  const report = {
    started, command: [command, ...args], dir, service: service?.url ?? 'none',
    sandbox: { tool: 'bwrap', version: bwrap.stdout.trim(), network: 'unshared', root: 'read-only', writable: [dir, ...writable], hidden: ['/run', '/tmp'],
      ...(drop ? { lowPort: { port: Number(service.port), bridge: 'uid 0 du bac à sable, CAP_NET_BIND_SERVICE et CAP_SETFCAP',
        command: { sandbox: 'bwrap imbriqué', uid: drop.uid, gid: drop.gid, capabilities: 'aucune (--cap-drop ALL)' } } } : {}) },
    env: Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'PATH')),
    exitCode: run.status, signal: run.signal, error: run.error?.message ?? null, capture: 'pipe',
    stdoutSha256: digest, stdoutBytes: Buffer.byteLength(stdout), expected: options.expect, missing,
    stderrTail: run.stderr.split('\n').slice(-20).join('\n'),
  };
  if (options.trace) {
    writeFileSync(options.trace, stdout);
    writeFileSync(`${options.trace}.recette.json`, `${JSON.stringify(report, null, 2)}\n`);
  }
  writeSync(1, stdout);
  if (run.stderr) process.stderr.write(run.stderr.endsWith('\n') ? run.stderr : `${run.stderr}\n`);
  process.stderr.write(`${JSON.stringify({ exitCode: report.exitCode, stdoutSha256: digest, missing })}\n`);
  if (run.error) process.exit(2);
  if (missing.length) process.exit(3);
  process.exit(run.status ?? 2);
}
