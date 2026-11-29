"""Recette bout en bout : vrai Code Buddy + vraie appli Reachy + vrai moteur speech-to-speech local.

Le moteur (ASR, LLM, TTS) tourne à part en 127.0.0.1 ; ce banc ne le lance pas.
Un relais WebSocket transparent horodate les événements Realtime sans les modifier.
Audio : uniquement les nœuds virtuels cb-voice-bench-* créés et retirés ici.
"""
import argparse
import asyncio
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import threading
import time
from urllib.parse import urlsplit
import uuid
import wave

import numpy as np
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('bench', ROOT / 'scripts/voice-bench/banc-hote-pipewire.py')
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)
live_spec = importlib.util.spec_from_file_location('live', ROOT / 'tests/sensory/reachy-live-test.py')
live = importlib.util.module_from_spec(live_spec)
live_spec.loader.exec_module(live)
TSX = ROOT / 'node_modules/tsx/dist/loader.mjs'


def local_ws(value):
    url = urlsplit(value)
    if url.scheme != 'ws' or url.hostname != '127.0.0.1' or url.username or url.password or url.fragment:
        raise argparse.ArgumentTypeError('Moteur Realtime en ws://127.0.0.1 exclusivement')
    return value


def ms(observations, end, start):
    if end in observations and start in observations:
        return round((observations[end] - observations[start]) / 1e6, 1)
    return None


async def run(args):
    output = args.sortie.resolve()
    output.mkdir(parents=True, exist_ok=False)
    prefix = 'cb-voice-bench-' + uuid.uuid4().hex[:12]
    before = live.dump_graph()
    owned, threads, events = [], [], []
    server = injection = None
    observations = {'mode': 'moteur local réel (ASR, LLM, TTS) via relais horodaté', 'prefix': prefix,
                    'engine_url': args.realtime_url, 'phrase': args.phrase}
    connected, answered, greeted = asyncio.Event(), asyncio.Event(), asyncio.Event()
    state = {'tool_done': False, 'input_done': False}
    api_port, relay_port = live.free_port(), live.free_port()
    workdir = output / 'buddy-cwd'
    workdir.mkdir()
    if args.temoin:
        # Fichier vu par les vrais outils Code Buddy, relatif au cwd isolé du serveur.
        # Extension .md : le *.txt du .gitignore du dépôt le masquerait à list_directory.
        (workdir / 'note.md').write_text(args.temoin + '\n')
    config = {
        'python': str(Path(args.python).absolute()), 'stateDir': str(output / 'state'),
        'realtimeUrl': f'ws://127.0.0.1:{relay_port}/v1/realtime',
        'inputNode': prefix + '-mic', 'outputNode': prefix + '-out', 'tools': args.tools,
        'transcriptionLanguage': args.langue,
    }
    (output / 'config.json').write_text(json.dumps(config))
    upstream = urlsplit(args.realtime_url)

    def note(direction, event):
        kind = event.get('type', '?')
        now = time.monotonic_ns()
        row = {'t_ns': now, 'dir': direction, 'type': kind}
        if kind == 'conversation.item.input_audio_transcription.completed':
            row['transcript'] = event.get('transcript')
            if state['input_done']:
                observations.setdefault('transcript_ns', now)
                observations.setdefault('transcript', event.get('transcript'))
        elif kind == 'response.function_call_arguments.done':
            row.update(name=event.get('name'), arguments=event.get('arguments'))
            observations.setdefault('tool_call_ns', now)
            observations.setdefault('tool_call', {'name': event.get('name'), 'arguments': event.get('arguments')})
        elif kind == 'conversation.item.create' and event.get('item', {}).get('type') == 'function_call_output':
            row['output'] = event['item'].get('output')
            observations.setdefault('tool_result_ns', now)
            observations.setdefault('tool_result', event['item'].get('output'))
            state['tool_done'] = True
        elif kind == 'response.output_audio.delta':
            row['bytes'] = len(base64.b64decode(event.get('delta', '')))
            if state['input_done']:
                observations.setdefault('first_audio_delta_ns', now)
                if state['tool_done']:
                    observations.setdefault('first_audio_after_tool_ns', now)
        elif kind == 'response.output_audio_transcript.done':
            row['transcript'] = event.get('transcript')
            if state['tool_done']:
                observations.setdefault('answer_transcript', event.get('transcript'))
        elif kind == 'response.done':
            row['status'] = event.get('response', {}).get('status')
            if not state['input_done']:
                greeted.set()
            if state['tool_done'] and 'first_audio_after_tool_ns' in observations:
                observations.setdefault('answer_done_ns', now)
                answered.set()
        elif kind == 'session.update':
            row['session'] = event.get('session')
            connected.set()
        elif kind == 'input_audio_buffer.append':
            samples = np.frombuffer(base64.b64decode(event.get('audio', '')), dtype='<i2')
            if samples.size and np.max(np.abs(samples.astype(np.int32))) > 50:
                observations.setdefault('first_input_ns', now)
                observations['input_samples_nonzero'] = observations.get('input_samples_nonzero', 0) + int(np.count_nonzero(samples))
            return  # trop nombreux : compteur seulement
        elif kind == 'error':
            row['error'] = event.get('error')
        events.append(row)

    async def relay(client):
        target = f'ws://127.0.0.1:{upstream.port}{client.request.path}'
        async with connect(target, max_size=None) as engine:
            async def pump(source, sink, direction):
                async for message in source:
                    try:
                        note(direction, json.loads(message))
                    except (ValueError, TypeError):
                        pass
                    await sink.send(message)
            tasks = [asyncio.create_task(pump(client, engine, 'app->moteur')),
                     asyncio.create_task(pump(engine, client, 'moteur->app'))]
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    try:
        for command in bench.node_commands(prefix):
            owned.append(subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
        for _ in range(50):
            names = {x.get('info', {}).get('props', {}).get('node.name') for x in live.dump_graph()}
            if {prefix + '-mic', prefix + '-out.monitor'}.issubset(names):
                break
            await asyncio.sleep(.1)
        else:
            raise RuntimeError('Nœuds virtuels non disponibles')
        capture = subprocess.Popen(bench.capture_command(prefix + '-out.monitor'), stdout=subprocess.PIPE)
        owned.append(capture)

        def monitor():
            with (output / 'sortie.pcm').open('wb') as file:
                while block := capture.stdout.read1(640):
                    file.write(block)
                    level = np.max(np.abs(np.frombuffer(block[:len(block) // 2 * 2], dtype='<i2').astype(np.int32)), initial=0)
                    if level > 50 and state['input_done']:
                        observations.setdefault('first_output_after_input_ns', time.monotonic_ns())
                        if state['tool_done']:
                            observations.setdefault('first_output_after_tool_ns', time.monotonic_ns())

        threads.append(threading.Thread(target=monitor))
        threads[-1].start()
        server = await serve(relay, '127.0.0.1', relay_port, max_size=None)
        env = {k: os.environ[k] for k in ('PATH', 'LANG', 'XDG_RUNTIME_DIR', 'PIPEWIRE_REMOTE') if k in os.environ}
        home = output / 'home'
        home.mkdir()
        env.update(HOME=str(home), TMPDIR=str(output), CODEBUDDY_VOICE_REACHY='true',
                   CODEBUDDY_VOICE_REACHY_CONFIG=str(output / 'config.json'), CODEBUDDY_PROVIDER='ollama',
                   OLLAMA_HOST='http://127.0.0.1:1', CODEBUDDY_SENSORY_ENABLED='false')
        # cwd isolé : les fichiers d'état des outils (todo.md…) restent dans la sortie du banc.
        command = ['node', '--import', str(TSX), str(ROOT / 'src/index.ts'), 'server',
                   '--host', '127.0.0.1', '--port', str(api_port), '--no-auth']
        observations['command'] = command
        observations['buddy_start_ns'] = time.monotonic_ns()
        buddy = subprocess.Popen(command, cwd=workdir, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        owned.append(buddy)

        def log():
            with (output / 'application.log').open('w') as file:
                for line in buddy.stdout:
                    file.write(re.sub(r'(token=)[^\s]+', r'\1[masqué]', line))
                    file.flush()

        threads.append(threading.Thread(target=log))
        threads[-1].start()
        await asyncio.wait_for(connected.wait(), 90)
        observations['app_connected_ns'] = time.monotonic_ns()
        # Parler après la salutation : un tour qui la chevauche fausse VAD et transcription.
        try:
            await asyncio.wait_for(greeted.wait(), args.attente_salutation)
            observations['greeting_done_before_input'] = True
        except asyncio.TimeoutError:
            observations['greeting_done_before_input'] = False
        await asyncio.sleep(1.5)
        source = Path(args.entree).resolve()
        shutil.copyfile(source, output / 'entree.wav')
        injection = await asyncio.create_subprocess_exec(*bench.play_command(prefix + '-in', output / 'entree.wav'))
        observations['input_start_ns'] = time.monotonic_ns()
        await asyncio.wait_for(injection.wait(), 30)
        observations['input_finished_ns'] = time.monotonic_ns()
        state['input_done'] = True
        await asyncio.wait_for(answered.wait(), args.delai)
        await asyncio.sleep(4)
        todo = workdir / 'todo.md'
        observations['todo_md'] = todo.read_text() if todo.exists() else None
        try:
            result = json.loads(observations.get('tool_result') or '{}')
        except ValueError:
            result = {}
        observations['tool_success'] = result.get('success') is True
        observations['tool_requires_confirmation'] = result.get('requiresConfirmation') is True
        expected = observations['tool_requires_confirmation'] if args.attendu == 'confirmation' else observations['tool_success']
        observations['ok'] = expected and 'first_output_after_tool_ns' in observations
    finally:
        if injection is not None and injection.returncode is None:
            injection.terminate()
            await injection.wait()
        for child in reversed(owned):
            if child.poll() is None:
                child.terminate()
            try:
                await asyncio.to_thread(child.wait, timeout=12)
            except subprocess.TimeoutExpired:
                child.kill()
                await asyncio.to_thread(child.wait)
        if server:
            server.close()
            await server.wait_closed()
        for thread in threads:
            thread.join(timeout=3)
        after = live.dump_graph()
        names_after = {x.get('info', {}).get('props', {}).get('node.name') for x in after}
        observations['owned_nodes_left'] = sorted(n for n in names_after if n and n.startswith(prefix))
        before_nodes = {x['id']: x for x in before if x['type'] == 'PipeWire:Interface:Node'}
        after_nodes = {x['id'] for x in after if x['type'] == 'PipeWire:Interface:Node'}
        # Nom et classe : distinguer un flux tiers terminé d'un nœud réel touché par le banc.
        observations['preexisting_nodes_removed'] = [
            {'id': node_id, **{key: before_nodes[node_id].get('info', {}).get('props', {}).get(key)
                               for key in ('node.name', 'media.class', 'application.name', 'application.process.id')}}
            for node_id in sorted(set(before_nodes) - after_nodes)]
        observations['children_exit'] = [p.returncode for p in owned]
        observations['state_directories_left'] = [p.name for p in (output / 'state').glob('reachy-*')]
        observations['latences_ms'] = {
            'demarrage_buddy_jusqu_a_session': ms(observations, 'app_connected_ns', 'buddy_start_ns'),
            'fin_parole_vers_transcription': ms(observations, 'transcript_ns', 'input_finished_ns'),
            'fin_parole_vers_appel_outil': ms(observations, 'tool_call_ns', 'input_finished_ns'),
            'aller_retour_outil_code_buddy': ms(observations, 'tool_result_ns', 'tool_call_ns'),
            'fin_parole_vers_premier_son_moniteur': ms(observations, 'first_output_after_input_ns', 'input_finished_ns'),
            'resultat_outil_vers_premier_son_moniteur': ms(observations, 'first_output_after_tool_ns', 'tool_result_ns'),
            'fin_parole_vers_fin_reponse': ms(observations, 'answer_done_ns', 'input_finished_ns'),
        }
        if (output / 'sortie.pcm').exists():
            with wave.open(str(output / 'sortie-enregistree.wav'), 'wb') as wav:
                wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                wav.writeframes((output / 'sortie.pcm').read_bytes())
            (output / 'sortie.pcm').unlink()
        (output / 'evenements.json').write_text(json.dumps(events, indent=1, ensure_ascii=False))
        (output / 'resultat.json').write_text(json.dumps(observations, indent=2, ensure_ascii=False))
        print(json.dumps({k: v for k, v in observations.items() if not k.endswith('_ns') and k != 'command'},
                         indent=2, ensure_ascii=False))
        assert not observations['owned_nodes_left'], observations
        assert not observations['state_directories_left'], observations
        # Seul un flux tiers (Stream/*) peut disparaître pendant le banc ; jamais un périphérique.
        assert all(str(node.get('media.class', '')).startswith('Stream/') for node in observations['preexisting_nodes_removed']), observations
    assert observations.get('ok'), 'Conversation incomplète : voir evenements.json'


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--python', required=True, help='Python du venv de l’application Reachy')
    parser.add_argument('--sortie', type=Path, required=True)
    parser.add_argument('--realtime-url', type=local_ws, required=True)
    parser.add_argument('--entree', required=True, help='WAV mono 16 kHz de la demande parlée')
    parser.add_argument('--phrase', required=True, help='Texte de la demande (référence)')
    parser.add_argument('--tools', nargs='+', default=['todo_update'])
    parser.add_argument('--langue', default='fr', help='Langue de session envoyée au moteur (fr ou auto)')
    parser.add_argument('--attente-salutation', type=float, default=60)
    parser.add_argument('--temoin', help='Texte du fichier note.md placé dans le cwd du serveur')
    parser.add_argument('--attendu', choices=['succes', 'confirmation'], default='succes',
                        help='Résultat attendu de Code Buddy : exécution, ou refus faute de confirmation')
    parser.add_argument('--delai', type=float, default=180)
    asyncio.run(run(parser.parse_args()))
