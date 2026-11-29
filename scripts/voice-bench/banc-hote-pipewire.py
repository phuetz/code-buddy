#!/usr/bin/env python3
"""Banc hôte silencieux : 30 tours × 3 passages × avant/après, uniquement nœuds virtuels."""
import argparse
import array
import json
import math
import os
from pathlib import Path
import shlex
import shutil
import signal
import socket
import subprocess
import threading
import time
import urllib.request
import uuid
import wave

RATE = 16000
FLAGS = ('CODEBUDDY_VOICE_SINGLE_ENDPOINT', 'CODEBUDDY_VOICE_ACT_SHORT',
         'CODEBUDDY_VOICE_BARGE_STAGED', 'CODEBUDDY_VOICE_LOCAL_PRESENCE')


def node_commands(prefix):
    if not prefix.startswith('cb-voice-bench-') or not prefix[15:] or not all(c in '0123456789abcdef' for c in prefix[15:]):
        raise ValueError('Préfixe de banc invalide')
    return [
        ['pw-loopback', '--channels', '1', '-m', 'MONO',
         '--capture-props', f'node.name={prefix}-{sink} media.class=Audio/Sink node.autoconnect=false',
         '--playback-props', f'node.name={prefix}-{source} media.class=Audio/Source node.autoconnect=false']
        for sink, source in [('in', 'mic'), ('out', 'out.monitor')]
    ]


def check_target(target):
    import re
    if not re.fullmatch(r'cb-voice-bench-[a-f0-9]+-(in|mic|out|out\.monitor)', target):
        raise ValueError('Cible virtuelle invalide')


def capture_command(source):
    check_target(source)
    return ['pw-record', '--target', source, '--format', 's16', '--rate', '16000', '--channels', '1',
            '--latency', '10ms', '--properties', f'node.name={source}-capture node.dont-fallback=true node.dont-reconnect=true node.dont-move=true', '-']


def play_command(sink, path):
    check_target(sink)
    return ['pw-play', '--target', sink, '--properties',
            f'node.name={sink}-injection node.dont-fallback=true node.dont-reconnect=true node.dont-move=true', str(path)]


def instance_env(args, prefix, variant, port, bridge_port, run):
    # Allowlist: no user tokens, login profiles, production .env or credentials.
    env = {k: os.environ[k] for k in ('PATH', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'PULSE_SERVER') if k in os.environ}
    env.update({
        'HOME': str(run / 'home'), 'TMPDIR': str(run / 'tmp'),
        'XDG_CONFIG_HOME': str(run / 'home' / '.config'), 'XDG_CACHE_HOME': str(run / 'home' / '.cache'),
        'PULSE_SINK': f'{prefix}-out', 'PULSE_SOURCE': f'{prefix}-mic',
        'PULSE_PROP': 'node.dont-fallback=true node.dont-reconnect=true node.dont-move=true',
        'CODEBUDDY_VOICE_HOST_BENCH': 'true', 'CODEBUDDY_VOICE_MONITOR_SOURCE': f'{prefix}-out.monitor',
        'CODEBUDDY_VOICE_BENCH_PORT': str(port), 'CODEBUDDY_SENSORY_PORT': str(bridge_port),
        'CODEBUDDY_VOICE_BENCH_WORK': str(run / 'work'),
        'CODEBUDDY_VOICE_LATENCY': 'true', 'CODEBUDDY_VOICE_LATENCY_JSONL': str(run / 'events.jsonl'),
        'CODEBUDDY_SPEECH_ENGINE': 'sherpa-rs', 'CODEBUDDY_SPEECH_STT_BIN': str(args.sense_bin),
        'CODEBUDDY_SPEECH_FALLBACK': 'false', 'CODEBUDDY_SPEECH_LOG_TRANSCRIPTS': 'false',
        'BUDDY_SENSE_ORGANS': 'audio', 'BUDDY_SENSE_MIC_SOURCE': f'{prefix}-mic',
        'BUDDY_SENSE_AEC': 'off', 'BUDDY_SENSE_STT_ENGINE': 'sherpa-rs',
        'BUDDY_SENSE_STT_MODEL_DIR': str(args.model_dir), 'BUDDY_SENSE_END_SILENCE_MS': '420',
        'BUDDY_SENSE_SMART_TURN': 'false',
        'BUDDY_SENSE_BRIDGE_URL': f'ws://127.0.0.1:{bridge_port}',
        'OLLAMA_HOST': args.ollama, 'GROK_BASE_URL': args.ollama.rstrip('/') + '/v1',
        'GROK_MODEL': args.model, 'CODEBUDDY_PROVIDER': 'ollama', 'CODEBUDDY_MAX_TOKENS': '96',
        'LD_LIBRARY_PATH': str(args.sense_lib_dir), 'OMP_NUM_THREADS': '2',
    })
    env.update({flag: 'true' if variant == 'after' else 'false' for flag in FLAGS})
    return env


class Resources:
    def __init__(self, run=subprocess.run, popen=subprocess.Popen):
        self.run, self.popen = run, popen
        self.processes, self.files = [], []

    def start(self, command, **kwargs):
        child = self.popen(command, start_new_session=True, **kwargs)
        self.processes.append(child)
        return child

    def stop_processes(self):
        errors = []
        for child in reversed(self.processes):
            # All these groups were created here, even if the leader already exited.
            try:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=3)
                except (OSError, subprocess.SubprocessError) as error:
                    errors.append(f'process group {child.pid}: {error}')
            except ProcessLookupError:
                pass
            except (OSError, subprocess.SubprocessError) as error:
                errors.append(f'process group {child.pid}: {error}')
        self.processes.clear()
        for file in self.files:
            file.close()
        self.files.clear()
        if errors:
            raise RuntimeError('; '.join(errors))

    def close(self):
        self.stop_processes()


class Monitor:
    """Observation à réception des blocs monitor ; aucun timestamp de lancement du lecteur."""
    def __init__(self, child, raw_path):
        self.child = child
        self.raw = raw_path.open('xb')
        self.first = self.last = None
        self.frames = 0
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        carry = b''
        try:
            while True:
                block = self.child.stdout.read(320)
                if not block:
                    break
                at = time.monotonic_ns()
                self.raw.write(block)
                block = carry + block
                length = len(block) // 2 * 2
                carry = block[length:]
                samples = array.array('h', block[:length])
                if os.sys.byteorder != 'little':
                    samples.byteswap()
                voiced = [i for i, value in enumerate(samples) if abs(value) > 50]
                with self.lock:
                    self.frames += len(samples)
                    if voiced:
                        # Reception-time clock; buffering uncertainty is explicitly retained.
                        if self.first is None:
                            self.first = at - (len(samples) - 1 - voiced[0]) * 1_000_000_000 // RATE
                        self.last = at
        finally:
            self.raw.close()

    def reset(self):
        with self.lock:
            self.first = self.last = None

    def snapshot(self):
        with self.lock:
            return {'firstObservedNs': self.first, 'lastObservedNs': self.last, 'capturedFrames': self.frames}


def free_ports(count):
    ports = []
    for port in range(5701, 65000):
        with socket.socket() as sock:
            try:
                sock.bind(('127.0.0.1', port))
            except OSError:
                continue
        ports.append(port)
        if len(ports) == count:
            return ports
    raise RuntimeError('Ports libres insuffisants')


def request(port, path='/state', method='GET'):
    req = urllib.request.Request(f'http://127.0.0.1:{port}{path}', method=method)
    with urllib.request.urlopen(req, timeout=3) as response:
        return json.load(response)


def percentile(values, q):
    values = sorted(values)
    return values[math.ceil(len(values) * q) - 1] if values else None


def capture_ready(run, prefix):
    # Only logs of this test instance; do not infer readiness from a PID or HTTP alone.
    sense = (run / 'sense.log').read_text(errors='replace')
    instance = (run / 'instance.log').read_text(errors='replace')
    return (f'live-audio: listening (pulse:{prefix}-mic,' in sense
            and '[sensory] daemon connected' in instance)


def input_file(corpus, item):
    name = item.get('human_reference_file', item['file'])
    if Path(name).name != name:
        raise ValueError('Fichier du corpus hors répertoire')
    path = corpus / name
    if path.is_symlink():
        raise ValueError('Lien symbolique de corpus refusé')
    return path


def first_signal_sample(path):
    with wave.open(str(path), 'rb') as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (RATE, 1, 2):
            raise ValueError('Corpus PCM mono 16 kHz 16 bits requis')
        samples = array.array('h', wav.readframes(wav.getnframes()))
    if os.sys.byteorder != 'little':
        samples.byteswap()
    return next((i for i, value in enumerate(samples) if abs(value) > 50), None)


def reference_end_ns(inp, item, first_sample):
    # Anchor the known corpus timeline to its FIRST observed signal, not the
    # last threshold crossing (background noise extends beyond human speech).
    if inp['firstObservedNs'] is None or first_sample is None:
        return None
    return inp['firstObservedNs'] + round((item['last_phoneme_ms'] / 1000 - first_sample / RATE) * 1e9)


def case_complete(state, expected):
    return (state['finals'] >= expected and state['finals'] >= state['starts']
            and not state['active'] and state['completed'] == state['accepted'])


def wait_case(port, child, expected):
    began = changed = time.monotonic()
    injection_end = None
    previous = None
    while True:
        now = time.monotonic()
        state = request(port)
        signature = tuple(state[k] for k in ('active', 'accepted', 'completed', 'starts', 'finals'))
        if signature != previous:
            changed, previous = now, signature
        code = child.poll()
        if code is not None:
            if code:
                raise RuntimeError('Injection du corpus échouée')
            if injection_end is None:
                injection_end = now
            quiet = now - max(changed, injection_end)
            if case_complete(state, expected) and quiet >= 2:
                return state, 'complete'
            # Empty/missing STT has no active response. Bound the observation,
            # label it incomplete, then destroy this case's capture and instance.
            if not state['active'] and quiet >= 8:
                return state, 'incomplete_capture'
            if now - injection_end >= 55:
                return state, 'response_timeout'
        elif now - began >= 30:
            raise RuntimeError('Injection bloquée')
        time.sleep(.1)


def run_case(args, repo, prefix, variant, passage, item):
    # One capture/instance per case: even a late/missing final cannot leak into
    # the next case. Null sinks remain shared, but every owned stream is closed.
    if type(item['id']) is not int or not 1 <= item['id'] <= 30:
        raise ValueError('Identifiant de tour hors corpus')
    run = args.sortie / variant / f'pass-{passage}' / f'tour-{item["id"]}'
    for sub in ('home', 'tmp', 'work'):
        (run / sub).mkdir(parents=True, exist_ok=False)
    port, bridge_port = free_ports(2)
    env = instance_env(args, prefix, variant, port, bridge_port, run)
    (run / 'config.json').write_text(json.dumps(env, indent=2))
    resources, monitors = Resources(), []
    try:
        for name, command in [('instance', ['node', '--import', 'tsx', str(repo / 'scripts/voice-bench/host-instance.ts')]),
                              ('sense', [str(args.sense_bin)])]:
            log = (run / f'{name}.log').open('xb'); resources.files.append(log)
            # Existing Rust contract forwards empty finals under repair. Only
            # the isolated capture child receives it: no repair dialogue in Lisa.
            child_env = {**env, 'CODEBUDDY_SENSORY_REPAIR': 'true'} if name == 'sense' else env
            resources.start(command, cwd=repo, env=child_env, stdout=log, stderr=subprocess.STDOUT)
        for _ in range(120):
            try:
                request(port)
                if capture_ready(run, prefix):
                    break
            except (OSError, ValueError):
                pass
            time.sleep(.5)
        else:
            raise RuntimeError('Instance de test non prête')
        for direction in ('in', 'out'):
            target = f'{prefix}-mic' if direction == 'in' else f'{prefix}-out.monitor'
            monitors.append(Monitor(resources.start(capture_command(target), env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL), run / f'{direction}.raw'))
        time.sleep(2)
        if any(m.snapshot()['capturedFrames'] == 0 for m in monitors):
            raise RuntimeError('Moniteur virtuel sans échantillon')
        request(port, '/case?category=' + item['category'], 'POST')
        for monitor in monitors:
            monitor.reset()
        source = input_file(args.corpus, item)
        first_sample = first_signal_sample(source)
        log = (run / 'inject.log').open('xb'); resources.files.append(log)
        child = resources.start(play_command(f'{prefix}-in', source), env=env,
                                stdout=subprocess.DEVNULL, stderr=log)
        state, status = wait_case(port, child, 2 if item.get('pause_start_ms') is not None else 1)
        # poll reaps pw-play; it has no descendants. Avoid retaining an exited PID.
        if child.poll() is not None:
            resources.processes.remove(child)
        inp, out = (monitor.snapshot() for monitor in monitors)
        reference = reference_end_ns(inp, item, first_sample)
        delay = (out['firstObservedNs'] - reference) / 1e6 if out['firstObservedNs'] is not None and reference is not None else None
        return {'variant': variant, 'pass': passage, 'caseId': item['id'], 'category': item['category'],
                'scenario': item['scenario'], 'state': state, 'status': status,
                'injectedFile': source.name, 'referenceEndNs': reference,
                'input': inp, 'output': out, 'last_input_to_first_output_ms': delay,
                'boundary': 'corpus_reference_anchored_to_monitor_reception_not_DAC'}
    finally:
        try:
            resources.close()
        finally:
            for monitor in monitors:
                monitor.thread.join(timeout=2)
                if monitor.thread.is_alive():
                    raise RuntimeError('Lecteur de moniteur non terminé')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--a-blanc', action='store_true')
    parser.add_argument('--corpus', type=Path, required=True)
    parser.add_argument('--sortie', type=Path, required=True)
    parser.add_argument('--sense-bin', type=Path, required=True)
    parser.add_argument('--sense-lib-dir', type=Path, required=True)
    parser.add_argument('--model-dir', type=Path, required=True)
    parser.add_argument('--ollama', required=True, help='URL explicite du serveur Ollama du banc')
    parser.add_argument('--model', default='qwen3.5:4b')
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[2]
    args.sortie = args.sortie.resolve()
    if '_qa' not in args.sortie.parts:
        parser.error('La sortie doit être dans un dossier _qa (aucune copie de code dans Partage)')
    prefix = 'cb-voice-bench-' + uuid.uuid4().hex[:12]
    commands = node_commands(prefix)
    if args.a_blanc:
        print('# Avant puis après : 30 tours × 3 ; instance et capture neuves par cas ; aucun défaut système changé.')
        print('# sense seul reçoit CODEBUDDY_SENSORY_REPAIR=true pour rendre les finals vides observables.')
        for command in commands:
            print(shlex.join(command))
        print(shlex.join(capture_command(f'{prefix}-out.monitor')))
        print(shlex.join(capture_command(f'{prefix}-mic')))
        print(json.dumps(instance_env(args, prefix, 'after', 5701, 5702, args.sortie / 'after'), indent=2))
        print(shlex.join(['node', '--import', 'tsx', str(repo / 'scripts/voice-bench/host-instance.ts')]))
        print(shlex.join([str(args.sense_bin)]))
        print(shlex.join(play_command(f'{prefix}-in', args.corpus / 'tour-01.wav')))
        print('# finally: SIGTERM uniquement aux groupes créés ici ; nœuds retirés avec leurs processus, ordre inverse.')
        return
    for name in ('pw-loopback', 'pw-play', 'pw-record', 'pw-dump', 'node', 'espeak-ng', 'ffmpeg'):
        if not shutil.which(name):
            parser.error(f'Prérequis absent : {name}')
    for path in (args.sense_bin, args.sense_lib_dir, args.model_dir):
        if not path.exists():
            parser.error(f'Prérequis absent : {path}')
    manifest = [json.loads(line) for line in (args.corpus / 'manifest.jsonl').read_text().splitlines()]
    if len(manifest) != 30 or any(Path(row['file']).name != row['file'] for row in manifest):
        parser.error('Corpus attendu : 30 fichiers locaux')
    for row in manifest:
        input_file(args.corpus, row)
    # Validate PipeWire without changing its graph or defaults.
    subprocess.run(['pw-dump'], check=True, capture_output=True, timeout=10)
    args.sortie.mkdir(parents=True, exist_ok=False)
    resources = Resources()
    results = []
    monitors = []
    def interrupted(_signum, _frame):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        for command in commands:
            resources.start(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        for variant in ('before', 'after'):
            for passage in range(1, 4):
                for item in manifest:
                    row = run_case(args, repo, prefix, variant, passage, item)
                    results.append(row)
                    (args.sortie / 'results.json').write_text(json.dumps(results, indent=2))
                    print(f'{variant} passage={passage} tour={item["id"]} status={row["status"]} monitor_ms={row["last_input_to_first_output_ms"]}', flush=True)
        groups = {}
        for variant in ('before', 'after'):
            for category in ('conversation', 'act'):
                rows = [r for r in results if r['variant'] == variant and r['category'] == category]
                values = [r['last_input_to_first_output_ms'] for r in rows if r['status'] == 'complete' and r['last_input_to_first_output_ms'] is not None]
                groups[f'{variant}/{category}'] = {'n': len(rows), 'observed': len(values), 'incomplete': sum(r['status'] != 'complete' for r in rows),
                    'p50_ms': percentile(values, .5), 'p95_ms': percentile(values, .95),
                    'premature': sum(v < 0 for v in values)}
        (args.sortie / 'summary.json').write_text(json.dumps({'groups': groups,
            'clock': 'CLOCK_MONOTONIC, Node hrtime + Python monotonic_ns',
            'limit': 'software monitor reception; buffering uncertainty uncalibrated; not physical acoustics/AEC'}, indent=2))
    finally:
        resources.close()
        for monitor in monitors:
            monitor.thread.join(timeout=2)


if __name__ == '__main__':
    main()
