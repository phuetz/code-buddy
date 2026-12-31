"""Recette à blanc : vrai Code Buddy + vraie appli Reachy + Realtime simulé, sans ASR/LLM."""
import argparse
import asyncio
import base64
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import threading
import time
import uuid
import wave

import numpy as np
from websockets.asyncio.server import serve

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('bench', ROOT / 'scripts/voice-bench/banc-hote-pipewire.py')
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def buddy_command(port, compiled):
    entry = ['node', str(ROOT / 'dist/index.js')] if compiled else [
        'node', '--import', str(ROOT / 'node_modules/tsx/dist/loader.mjs'), str(ROOT / 'src/index.ts'),
    ]
    return [*entry, 'server', '--host', '127.0.0.1', '--port', str(port), '--no-auth']


def dump_graph():
    # pw-dump peut émettre plusieurs tableaux si le graphe change pendant sa lecture.
    text = subprocess.check_output(['pw-dump', '-N'], text=True)
    decoder = json.JSONDecoder()
    objects = {}
    while text.strip():
        rows, end = decoder.raw_decode(text.lstrip())
        for row in rows:
            if row.get('info', True) is None:
                objects.pop(row['id'], None)
            else:
                objects[row['id']] = row
        text = text.lstrip()[end:]
    return list(objects.values())


async def run(args):
    output = args.sortie.resolve()
    output.mkdir(parents=True, exist_ok=False)
    prefix = 'cb-voice-bench-' + uuid.uuid4().hex[:12]
    before = dump_graph()
    owned = []
    log_thread = None
    monitor_thread = None
    server = None
    injection = None
    observations = {'mode': 'Realtime simulé : aucune reconnaissance vocale ni LLM', 'prefix': prefix}
    trigger = asyncio.Event()
    connected = asyncio.Event()
    finished = asyncio.Event()
    api_port, realtime_port = free_port(), free_port()
    sentinel = 'temoin-' + uuid.uuid4().hex
    workdir = output / 'buddy-cwd'
    workdir.mkdir()
    (workdir / 'temoin.md').write_text(sentinel)
    config = {
        'python': str(Path(args.python).absolute()), 'stateDir': str(output / 'state'),
        'realtimeUrl': f'ws://127.0.0.1:{realtime_port}/v1/realtime',
        'inputNode': prefix + '-mic', 'outputNode': prefix + '-out', 'tools': ['view_file'],
    }
    (output / 'config.json').write_text(json.dumps(config))

    async def realtime(websocket):
        async def send(kind, **fields):
            await websocket.send(json.dumps({'type': kind, 'event_id': uuid.uuid4().hex, **fields}))

        async def issue_tool():
            await trigger.wait()
            observations['transcript_simulated_ns'] = time.monotonic_ns()
            await send('conversation.item.input_audio_transcription.completed', item_id='input-1', content_index=0,
                       transcript='Lisa, lis le fichier du banc.')
            await send('response.function_call_arguments.done', name='view_file', call_id='call-1',
                       response_id='tool-response', item_id='tool-1', output_index=0,
                       arguments=json.dumps({'path': 'temoin.md'}))

        tool_task = asyncio.create_task(issue_tool())
        try:
            async for text in websocket:
                event = json.loads(text)
                kind = event['type']
                if kind == 'session.update':
                    observations['session'] = event['session']
                    connected.set()
                elif kind == 'input_audio_buffer.append':
                    samples = np.frombuffer(base64.b64decode(event['audio']), dtype='<i2')
                    if samples.size and np.max(np.abs(samples.astype(np.int32))) > 50:
                        observations.setdefault('first_input_ns', time.monotonic_ns())
                        observations['input_samples_nonzero'] = observations.get('input_samples_nonzero', 0) + int(np.count_nonzero(samples))
                elif kind == 'response.create':
                    # Acquitter aussi la salutation initiale, sans son ni modèle.
                    await send('response.created', response={'id': 'greeting', 'status': 'in_progress'})
                    await send('response.done', response={'id': 'greeting', 'status': 'completed', 'output': []})
                elif kind == 'conversation.item.create' and event['item']['type'] == 'function_call_output':
                    result = json.loads(event['item']['output'])
                    observations['tool_result'] = result
                    observations['tool_result_ns'] = time.monotonic_ns()
                    if sentinel not in json.dumps(result) or not result.get('success'):
                        raise AssertionError('Le vrai outil Code Buddy ne retourne pas le témoin')
                    subprocess.run(['espeak-ng', '-v', 'fr-fr', '-w', str(output / 'reponse-source.wav'),
                                    'Le fichier du banc a été lu par Code Buddy.'], check=True)
                    subprocess.run(['ffmpeg', '-v', 'error', '-i', str(output / 'reponse-source.wav'),
                                    '-ar', '16000', '-ac', '1', str(output / 'reponse.wav')], check=True)
                    with wave.open(str(output / 'reponse.wav')) as wav:
                        pcm = wav.readframes(wav.getnframes())
                    await send('response.created', response={'id': 'answer', 'status': 'in_progress'})
                    await send('response.output_audio.delta', response_id='answer', item_id='answer-1', output_index=0,
                               content_index=0, delta=base64.b64encode(pcm).decode())
                    await send('response.output_audio_transcript.done', response_id='answer', item_id='answer-1',
                               output_index=0, content_index=0, transcript='Le fichier du banc a été lu par Code Buddy.')
                    await send('response.output_audio.done', response_id='answer', item_id='answer-1', output_index=0, content_index=0)
                    await send('response.done', response={'id': 'answer', 'status': 'completed', 'output': []})
                    finished.set()
        finally:
            tool_task.cancel()
            await asyncio.gather(tool_task, return_exceptions=True)

    try:
        for command in bench.node_commands(prefix):
            owned.append(subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE))
        for _ in range(50):
            nodes = dump_graph()
            names = {x.get('info', {}).get('props', {}).get('node.name') for x in nodes}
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
                    if np.max(np.abs(np.frombuffer(block[:len(block)//2*2], dtype='<i2').astype(np.int32)), initial=0) > 50:
                        observations.setdefault('first_output_ns', time.monotonic_ns())

        monitor_thread = threading.Thread(target=monitor)
        monitor_thread.start()
        server = await serve(realtime, '127.0.0.1', realtime_port)
        env = {k: os.environ[k] for k in ('PATH', 'LANG', 'XDG_RUNTIME_DIR', 'PIPEWIRE_REMOTE') if k in os.environ}
        home = output / 'home'
        home.mkdir()
        env.update(HOME=str(home), TMPDIR=str(output), CODEBUDDY_VOICE_REACHY='true',
                   CODEBUDDY_VOICE_REACHY_CONFIG=str(output / 'config.json'), CODEBUDDY_PROVIDER='ollama',
                   OLLAMA_HOST='http://127.0.0.1:1', CODEBUDDY_SENSORY_ENABLED='false')
        command = buddy_command(api_port, args.compiled)
        observations['command'] = command
        buddy = subprocess.Popen(command, cwd=workdir, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        owned.append(buddy)

        def log():
            with (output / 'application.log').open('w') as file:
                for line in buddy.stdout:
                    file.write(re.sub(r'(token=)[^\s]+', r'\1[masqué]', line))
                    file.flush()

        log_thread = threading.Thread(target=log)
        log_thread.start()
        await asyncio.wait_for(connected.wait(), 45)
        await asyncio.sleep(2)
        graph = dump_graph()
        node_names = {row['id']: row.get('info', {}).get('props', {}).get('node.name', '')
                      for row in graph if row.get('type') == 'PipeWire:Interface:Node'}
        links = []
        for row in graph:
            if row.get('type') == 'PipeWire:Interface:Link':
                info = row['info']
                pair = [node_names.get(info.get(key), '') for key in ('output-node-id', 'input-node-id')]
                if any(name.startswith(prefix) for name in pair):
                    links.append(pair)
                    assert all(name.startswith(prefix) for name in pair), pair
        observations['links_before_injection'] = links
        subprocess.run(['espeak-ng', '-v', 'fr-fr', '-w', str(output / 'entree.wav'), 'Lisa, lis le fichier du banc.'], check=True)
        injection = await asyncio.create_subprocess_exec(*bench.play_command(prefix + '-in', output / 'entree.wav'))
        await asyncio.wait_for(injection.wait(), 15)
        observations['input_finished_ns'] = time.monotonic_ns()
        trigger.set()
        await asyncio.wait_for(finished.wait(), 25)
        await asyncio.sleep(6)
        assert observations.get('input_samples_nonzero', 0) > 1000, observations
        assert 'first_output_ns' in observations, observations
        observations['tool_roundtrip_ms'] = (observations['tool_result_ns'] - observations['transcript_simulated_ns']) / 1e6
        observations['input_end_to_audio_ms'] = (observations['first_output_ns'] - observations['input_finished_ns']) / 1e6
        observations['ok'] = True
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
        for thread in (monitor_thread, log_thread):
            if thread:
                thread.join(timeout=3)
        after = dump_graph()
        names_after = {x.get('info', {}).get('props', {}).get('node.name') for x in after}
        observations['owned_nodes_left'] = sorted(n for n in names_after if n and n.startswith(prefix))
        before_nodes = {x['id'] for x in before if x['type'] == 'PipeWire:Interface:Node'}
        after_nodes = {x['id'] for x in after if x['type'] == 'PipeWire:Interface:Node'}
        observations['preexisting_nodes_removed'] = sorted(before_nodes - after_nodes)
        observations['children_exit'] = [p.returncode for p in owned]
        observations['state_directories_left'] = [p.name for p in (output / 'state').glob('reachy-*')]
        observations['node_stderr'] = [p.stderr.read().decode() for p in owned[:2] if p.stderr]
        if (output / 'sortie.pcm').exists():
            with wave.open(str(output / 'sortie-enregistree.wav'), 'wb') as wav:
                wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
                wav.writeframes((output / 'sortie.pcm').read_bytes())
        (output / 'resultat.json').write_text(json.dumps(observations, indent=2, ensure_ascii=False))
        print(json.dumps({k: v for k, v in observations.items() if k not in ('session', 'tool_result')}, indent=2))
        assert not observations['owned_nodes_left'], observations
        assert not observations['state_directories_left'], observations


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--python', required=True)
    parser.add_argument('--sortie', type=Path, required=True)
    parser.add_argument('--compiled', action='store_true', help='Tester dist/index.js après npm run build')
    asyncio.run(run(parser.parse_args()))
