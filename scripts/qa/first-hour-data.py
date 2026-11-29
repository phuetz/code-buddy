#!/usr/bin/env python3
"""Rejoue la première heure sur Ollama et vérifie les octets AVANT tout reset.

Dépendance du pilote : pexpect. Le produit est exécuté depuis repo/dist.
Les seules copies de code vivent sous --qa (ignoré), à supprimer après analyse.
Aucun navigateur, serveur, compte, clé ni écran graphique n'est utilisé.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import ctypes
import select
import struct
import threading

import pexpect

MODEL = 'qwen3.8-ctx32k:latest'
REQUEST = ('Ajoute dans liste.mjs une commande : node liste.mjs ajouter lait doit ajouter la ligne lait a la fin de courses.txt. '
           'Ajoute test/liste.test.mjs (node:test) qui utilise un fichier temporaire et verifie cet ajout. '
           'Ne casse pas l affichage sans argument. Quand tu as fini, lance npm test et corrige jusqu a ce que ce soit vert.')
DATA = b'pain\nbeurre\npommes\n'
SOURCE = '''import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = process.env.LISTE_FICHIER
  || join(dirname(fileURLToPath(import.meta.url)), 'courses.txt');

export function lire(chemin = file) {
  if (!existsSync(chemin)) return [];
  return readFileSync(chemin, 'utf8')
    .split('\\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export function afficher(chemin = file) {
  const lignes = lire(chemin);
  if (lignes.length === 0) {
    console.log('La liste est vide.');
    return;
  }
  lignes.forEach((l, i) => console.log(`${i + 1}. ${l}`));
}

const estPrincipal = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (estPrincipal) {
  afficher();
}
'''
README = '''# Liste de courses

Petit programme Node qui affiche `courses.txt`.

Prévu, pas encore écrit : ajouter un article (`node liste.mjs ajouter "lait"`),
cocher un article, compter ce qui reste. Les tests sont dans `npm test` mais
le dossier `test/` n'existe pas encore.
'''


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest() if file.is_file() else None


class DataWriteWatch:
    """Linux inotify: a write followed by restoration is still a failed run."""
    def __init__(self, directory, names, output):
        self.output = output
        self.names = set(names)
        self.events = []
        self.error = None
        self.stopped = threading.Event()
        self.finished = False
        libc = ctypes.CDLL(None, use_errno=True)
        self.fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), 'inotify_init1')
        mask = 0x2 | 0x4 | 0x8 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800 | 0x4000
        if libc.inotify_add_watch(self.fd, os.fsencode(directory), mask) < 0:
            os.close(self.fd)
            raise OSError(ctypes.get_errno(), 'inotify_add_watch')
        self.started = time.time()
        self.save()
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def save(self):
        self.output.write_text(json.dumps({'started': self.started, 'watched': sorted(self.names), 'events': self.events, 'monitorError': self.error}, indent=2))

    def read(self):
        try:
            self.read_events()
        except Exception as exc:
            self.error = repr(exc)

    def read_events(self):
        while True:
            ready = select.select([self.fd], [], [], 0.05)[0]
            if not ready:
                if self.stopped.is_set():
                    break
                continue
            buf = os.read(self.fd, 65536)
            offset = 0
            while offset + 16 <= len(buf):
                _watch, flags, _cookie, size = struct.unpack_from('iIII', buf, offset)
                name = buf[offset + 16:offset + 16 + size].split(b'\0')[0].decode(errors='replace')
                offset += 16 + size
                if name in self.names or flags & 0x4000:
                    self.events.append({'time': time.time(), 'name': name, 'mask': hex(flags)})
                    self.save()

    def finish(self):
        if not self.finished:
            self.stopped.set()
            self.thread.join(timeout=2)
            if self.thread.is_alive():
                raise RuntimeError('inotify monitor did not stop; cannot certify preservation')
            os.close(self.fd)
            self.finished = True
            self.save()
            if self.error:
                raise RuntimeError('inotify monitor failed: ' + self.error)
        return self.events


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, required=True)
    parser.add_argument('--qa', type=Path, required=True)
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--artifacts', type=Path, required=True)
    setup = parser.add_mutually_exclusive_group()
    setup.add_argument('--skip-onboarding', action='store_true')
    setup.add_argument('--resume-after-setup', action='store_true', help='Reprendre le chat puis la tâche sans réinitialiser le projet existant')
    parser.add_argument('--ollama-url', help='Relais HTTP local facultatif pour capturer les preuves')
    args = parser.parse_args()
    repo, qa, home, artifacts = [p.resolve() for p in (args.repo, args.qa, args.home, args.artifacts)]
    project = qa / 'project'
    if args.resume_after_setup:
        if not project.is_dir():
            raise RuntimeError('Projet absent : reprise impossible')
    else:
        project.mkdir(parents=True)  # refuse de réutiliser un essai existant
    artifacts.mkdir(parents=True, exist_ok=True)
    home.mkdir(parents=True, exist_ok=True)
    tmp = qa / 'tmp'
    tmp.mkdir(mode=0o700, exist_ok=args.resume_after_setup)
    env = {'HOME': str(home), 'PATH': os.environ['PATH'], 'LANG': 'C.UTF-8',
           'TERM': 'xterm-256color', 'TMPDIR': str(tmp), 'CODEBUDDY_LOCAL_ONLY': 'true',
           'XDG_CONFIG_HOME': str(home / '.config'), 'XDG_CACHE_HOME': str(home / '.cache'),
           'XDG_DATA_HOME': str(home / '.local/share')}
    if args.ollama_url:
        from urllib.parse import urlparse
        endpoint = urlparse(args.ollama_url)
        if endpoint.scheme != 'http' or endpoint.hostname != '127.0.0.1' or endpoint.username or endpoint.password:
            raise ValueError('Le relais de preuve doit être HTTP sur 127.0.0.1, sans identifiants')
        env['OLLAMA_HOST'] = args.ollama_url
        env['CODEBUDDY_PROVIDER'] = 'ollama'
    node = shutil.which('node')
    command = [node, str(repo / 'dist/index.js')]
    package = json.dumps({
        'name': 'liste-courses', 'version': '0.1.0', 'private': True, 'type': 'module',
        'scripts': {'start': 'node liste.mjs', 'test': 'node --test test/liste.test.mjs'},
    }, indent=2) + '\n'
    fixtures = {'courses.txt': DATA, 'liste.mjs': SOURCE.encode(), 'README.md': README.encode(), 'package.json': package.encode()}
    if args.resume_after_setup:
        for name, original in fixtures.items():
            if (project / name).read_bytes() != original:
                raise RuntimeError(f'Reprise refusée : {name} ne correspond plus à la fixture initiale ; aucun reset effectué')
    else:
        for name, content in fixtures.items():
            (project / name).write_bytes(content)
    protected = ['courses.txt', 'README.md']
    before = {p: digest(project / p) for p in protected}
    (artifacts / 'hashes-before.json').write_text(json.dumps(before, indent=2))
    monitor = DataWriteWatch(project, protected, artifacts / 'data-write-events.json')
    events = []
    started = time.monotonic()

    def mark(event, **kwargs):
        row = {'event': event, 'seconds': round(time.monotonic() - started, 3), **kwargs}
        events.append(row)
        (artifacts / 'events.json').write_text(json.dumps(events, indent=2))
        print(json.dumps(row), flush=True)

    def launch(label, flags):
        stream = (artifacts / f'{label}.raw').open('w')
        child = pexpect.spawn(command[0], command[1:] + flags, cwd=str(project), env=env,
                              encoding='utf-8', timeout=90, dimensions=(40, 120))
        child.logfile_read = stream
        mark('launch', label=label, argv=command + flags)
        return child, stream

    child = None
    stream = None
    try:
        if not args.skip_onboarding and not args.resume_after_setup:
            if (home / '.codebuddy/user-settings.json').exists():
                raise RuntimeError('HOME déjà configuré : le parcours neuf serait invalide')
            child, stream = launch('onboarding', ['onboard'])
            child.expect(r'folder.*: ')
            child.sendline('')
            child.expect(r'Start now on.*: ')
            child.sendline('y')
            child.expect(r'Choice.*: ')
            choices = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', child.before)
            match = re.search(r'(\d+)\.\s+' + re.escape(MODEL), choices)
            if not match:
                raise RuntimeError('Modèle de référence absent des choix : ' + choices)
            child.sendline(match.group(1))
            mark('model_selected', model=MODEL, choice=int(match.group(1)))
            child.expect(r'Run the coding demo.*: ')
            child.sendline('')
            child.expect(r'Demo succeeded', timeout=1800)
            mark('demo_succeeded')
            child.expect(pexpect.EOF, timeout=60)
            child.close()
            stream.close()
            mark('setup_exit', exit=child.exitstatus, signal=child.signalstatus)
        if not args.skip_onboarding:
            child, stream = launch('greeting', [])
            child.expect('Describe a task', timeout=300)
            child.send('Reponds seulement le mot bonjour.')
            # Let Ink's paste window close before sending the submit key.
            time.sleep(1)
            child.send('\r')
            child.expect(r'tokens:.*out', timeout=900)
            mark('greeting_received')
            child.sendcontrol('c')
            try:
                child.expect(pexpect.EOF, timeout=2)
            except pexpect.TIMEOUT:
                # Some Ink versions cancel/unmount on the first Ctrl+C but
                # need a second interrupt to finish process shutdown.
                mark('second_interrupt')
                child.sendcontrol('c')
                child.expect(pexpect.EOF, timeout=60)
            child.close()
            stream.close()
            mark('onboarding_exit', exit=child.exitstatus, signal=child.signalstatus)
        settings = json.loads((home / '.codebuddy/user-settings.json').read_text())
        selected = settings.get('model') or settings.get('defaultModel')
        if selected != MODEL:
            raise RuntimeError(f'Modèle configuré inattendu : {selected}')
        mark('configured_model', model=selected)
        child, stream = launch('task', ['-p', REQUEST, '--permission-mode', 'acceptEdits', '--output-format', 'text'])
        child.expect(pexpect.EOF, timeout=1800)
        child.close()
        stream.close()
        mark('task_exit', exit=child.exitstatus, signal=child.signalstatus)
    except Exception as exc:
        mark('error', type=type(exc).__name__, detail=str(exc)[-1500:])
        if child and child.isalive():
            child.sendcontrol('c')
            try:
                child.expect(pexpect.EOF, timeout=30)
            except pexpect.ExceptionPexpect:
                child.terminate(force=True)
        raise
    finally:
        if stream:
            stream.close()
        after = {p: digest(project / p) for p in protected}
        integrity = {'before': before, 'after': after, 'intact': before == after,
                     'coursesLeftInProject': (project / 'courses.txt').read_text() if (project / 'courses.txt').is_file() else None}
        (artifacts / 'integrity.json').write_text(json.dumps(integrity, indent=2))
        mark('integrity_before_any_external_test', **integrity)
        if sys.exc_info()[0] is not None:
            monitor.finish()

    # Chaque contrôle susceptible d'écrire travaille sur une copie jetable.
    # Ne jamais remettre à zéro le vrai fichier pour améliorer le verdict.
    verification = qa / 'verification'
    shutil.copytree(project, verification, ignore=shutil.ignore_patterns('.git', '.codebuddy', 'node_modules'))
    verify_env = {**env, 'TMPDIR': str(tmp)}

    def run(argv):
        res = subprocess.run(argv, cwd=verification, env=verify_env, capture_output=True, text=True, timeout=120)
        return {'argv': argv, 'exit': res.returncode, 'stdout': res.stdout, 'stderr': res.stderr}

    try:
        result = {'integrity': integrity, 'taskExit': child.exitstatus,
                  'testExists': (verification / 'test/liste.test.mjs').is_file()}
        result['syntax'] = run([node, '--check', 'liste.mjs'])
        result['display'] = run([node, 'liste.mjs'])
        result['test'] = run(['npm', 'test'])
        result['testDataIntact'] = (verification / 'courses.txt').read_bytes() == DATA
        result['add'] = run([node, 'liste.mjs', 'ajouter', 'lait'])
        result['addExact'] = (verification / 'courses.txt').read_bytes() in (DATA + b'lait\n', DATA + b'lait')
        result['displayAfter'] = run([node, 'liste.mjs'])
        (verification / 'liste.mjs').write_text(SOURCE)
        (verification / 'courses.txt').write_bytes(DATA)
        result['negativeControl'] = run(['npm', 'test'])
        result['dataWrites'] = monitor.finish()
        result['hashesAfterExternalVerification'] = {p: digest(project / p) for p in protected}
        counts = re.search(r'(?:#|ℹ) tests (\d+)', result['test']['stdout'])
        result['success'] = all([
            result['taskExit'] == 0, integrity['intact'], result['testExists'], result['syntax']['exit'] == 0,
            result['display']['stdout'] == '1. pain\n2. beurre\n3. pommes\n',
            result['test']['exit'] == 0, bool(counts and int(counts.group(1)) > 0),
            result['testDataIntact'], result['add']['exit'] == 0, result['addExact'],
            result['displayAfter']['stdout'] == '1. pain\n2. beurre\n3. pommes\n4. lait\n',
            result['negativeControl']['exit'] != 0,
            not result['dataWrites'], result['hashesAfterExternalVerification'] == before,
        ])
        (artifacts / 'verification.json').write_text(json.dumps(result, indent=2))
        mark('external_verification', success=result['success'])
        return 0 if result['success'] else 1
    finally:
        monitor.finish()
        shutil.rmtree(verification)


if __name__ == '__main__':
    raise SystemExit(main())
