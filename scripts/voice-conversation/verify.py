#!/usr/bin/env python3
"""10 real resident turns. Only synthetic Piper files; capture is shimmed, playback is a file sink.
No credentials inherited, no microphone/speaker, no code copy. See docs/resident-conversation.md.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import threading
import time
import wave

REPO = Path(__file__).resolve().parents[2]
CASES = [
    (["Lisa, combien font deux", "plus deux ?"], .7, r'quatre|\b4\b'),
    (["Lisa, combien font trois", "plus trois ?"], 1.8, r'six|\b6\b'),
    (["Lisa, répète uniquement le mot banane."], 0, r'banane'),
    (["Lisa, combien font cinq moins deux ?"], 0, r'trois|\b3\b'),
    (["Lisa, quelle est la capitale de la France ?"], 0, r'paris'),
    (["Lisa, combien font dix divisé par deux ?"], 0, r'cinq|\b5\b'),
    (["Lisa, combien font quatre plus cinq ?"], 0, r'neuf|\b9\b'),
    (["Lisa, dis le mot bonjour."], 0, r'bonjour'),
    (["Lisa, demande-moi seulement : veux-tu continuer ?"], 0, r'continu'),
    (["Oui."], 0, r'continu|bien|accord|parfait|parti|suite|allons'),
]
SHIM = '''#!/usr/bin/python3
import json, os, sys, time, wave, subprocess
from pathlib import Path
root = Path(os.environ['QA_ROOT'])
if Path(sys.argv[0]).name != 'arecord': sys.exit(99)
previous = 0
echoes = set()
while True:
    command = root / 'input.json'
    try: request = json.loads(command.read_text())
    except (FileNotFoundError, json.JSONDecodeError): request = {'id': 0}
    if request['id'] > previous:
        previous = request['id']
        with wave.open(request['wav'], 'rb') as wav:
            while True:
                block = wav.readframes(320)
                if not block: break
                sys.stdout.buffer.write(block.ljust(640, b'\\0')); sys.stdout.buffer.flush(); time.sleep(.02)
        with (root / 'capture.jsonl').open('a') as out:
            out.write(json.dumps({'id': previous, 'inputEnd': time.time()}) + '\\n')
    else:
        pending = [p for p in (root / 'output').glob('*.wav') if str(p) not in echoes]
        if pending:
            echo = pending[0]; echoes.add(str(echo))
            pcm = subprocess.check_output(['ffmpeg', '-nostdin', '-v', 'error', '-i', str(echo), '-f', 's16le', '-ar', '16000', '-ac', '1', '-'])
            for offset in range(0, len(pcm), 640):
                sys.stdout.buffer.write(pcm[offset:offset+640].ljust(640, b'\\0')); sys.stdout.buffer.flush(); time.sleep(.02)
            with (root / 'echo.jsonl').open('a') as out: out.write(json.dumps({'file': str(echo)}) + '\\n')
        else:
            sys.stdout.buffer.write(bytes(640)); sys.stdout.buffer.flush(); time.sleep(.02)
'''


NUMBER_WORDS = {'zéro': 0, 'zero': 0, 'un': 1, 'deux': 2, 'trois': 3, 'quatre': 4, 'cinq': 5, 'six': 6,
                'sept': 7, 'huit': 8, 'neuf': 9, 'dix': 10, 'onze': 11, 'douze': 12, 'treize': 13,
                'quatorze': 14, 'quinze': 15, 'seize': 16, 'vingt': 20, 'vingts': 20, 'trente': 30,
                'quarante': 40, 'cinquante': 50, 'soixante': 60, 'cent': 100, 'cents': 100, 'mille': 1000}
_NUMBER_WORD = '|'.join(sorted(NUMBER_WORDS, key=len, reverse=True))
# A hyphenated compound ("dix-sept", "quatre-vingts") is one number, never its last part.
_NUMBER_TOKEN = re.compile(rf"(?<![\w.,])(?:(?:{_NUMBER_WORD})(?:-(?:et-)?(?:{_NUMBER_WORD}))+|-?\d+(?:[.,]\d+)?|{_NUMBER_WORD})\b")
# Turn 10 answers the user's "Oui." to "veux-tu continuer ?": the meaning expected is an
# acknowledgement first, then at most an offer to go on — no refusal, closure or re-asking.
_GO_ON = r"(?:c'est parti|allons-y|continuons|on continue|je t'écoute|je suis là|vas-y)"
_ACK = (r"(?:parfait|très bien|super|génial|excellent|d'accord|bien|ok|okay|entendu|avec plaisir|bien sûr"
        rf"|ça marche|pas de (?:souci|problème)|{_GO_ON})")
_NOT_GOING_ON = re.compile(r"\b(?:ne|n'|non|pas|jamais|plus|mais|refus\w*|arrêt\w*|arrête\w*|stop|termin\w*|fin|"
                           r"au revoir|à bientôt|à plus|bonne (?:journée|soirée|nuit)|dommage|impossible|désolée?|adieu)\b")
_POLITE_NEGATIONS = re.compile(r"\bpas de (?:souci|problème)\b|\bn'hésite pas\b")


def _turn10_means_go_on(spoken):
    if len(spoken.split()) > 20 or len([s for s in re.split(r'[.!?…]+', spoken) if s.strip()]) > 2:
        return False  # trop long
    clauses = [c.strip() for c in re.split(r'[,;:.!?…]+', spoken) if c.strip()]
    # A bare "oui" echoes the user; it only acknowledges when an offer to go on follows.
    if clauses[:1] == ['oui'] and len(clauses) > 1 and re.fullmatch(_GO_ON, clauses[1]):
        clauses = clauses[1:]
    if not clauses or not re.fullmatch(_ACK, clauses[0]):
        return False  # pas d'accusé de réception en tête
    if _NOT_GOING_ON.search(_POLITE_NEGATIONS.sub(' ', spoken)):
        return False  # négation, refus ou clôture
    if any(not re.search(r"\b(?:tu|te|t'|toi|on|nous|suite|continu\w*|allons|je suis là|je t'écoute)", c) for c in clauses[1:]):
        return False  # hors sujet : la suite doit s'adresser à l'utilisateur ou à la conversation
    return not re.search(r"continu\w*\s*\?", spoken)  # redemande


def answer_is_correct(turn, reply, expected):
    """`expected` stays in the manifest for compatibility; the oracle is the fixed per-turn meaning below."""
    numeric = {1: 4, 2: 6, 4: 3, 6: 5, 7: 9}
    if turn in numeric:
        tokens = _NUMBER_TOKEN.findall(reply.lower())
        values = [NUMBER_WORDS.get(token, None) if not token[0] in '-0123456789' else float(token.replace(',', '.'))
                  for token in tokens]
        return bool(values) and values[-1] == numeric[turn] and not re.search(r"\b(?:pas|non)\b", reply, re.I)
    # This fixed corpus expects complete short replies, not an arbitrary string
    # containing the keyword (e.g. "Paris est en Italie" or "pas banane").
    spoken = re.sub(r"\s+", ' ', reply.casefold().replace('’', "'").replace('‘', "'")).strip()
    normalized = spoken.rstrip('.!? ').strip()
    phrases = {
        3: r'banane',
        5: r"(?:paris(?:, en france)?|(?:la capitale de la france est|c'est) paris|paris est la capitale de la france)",
        8: r'bonjour',
        9: r'(?:veux[- ]tu continuer|souhaites[- ]tu continuer|est-ce que tu veux continuer)',
    }
    if turn == 10:
        return _turn10_means_go_on(spoken)
    return turn in phrases and bool(re.fullmatch(phrases[turn], normalized))


def port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path, help='new QA output directory, never reused')
    parser.add_argument('--python', required=True, help='Python with faster_whisper and websocket-client')
    parser.add_argument('--ear-python', help='Python with websocket-client (defaults to --python)')
    parser.add_argument('--fixtures', type=Path, help='reuse frozen turn WAVs from an earlier bank')
    parser.add_argument('--whisper-model', required=True, help='existing local model directory (offline)')
    parser.add_argument('--voice', required=True, help='Piper ONNX voice')
    parser.add_argument('--piper', default='piper')
    parser.add_argument('--ollama', default=os.environ.get('OLLAMA_HOST', 'http://127.0.0.1:11434'))
    parser.add_argument('--model', default='qwen3.8:27b')
    parser.add_argument('--reasoning-effort', default='medium', help='Ollama none/low/medium/high; tested: Qwen medium')
    args = parser.parse_args()
    subprocess.run([args.ear_python or args.python, '-B', '-c', 'import websocket'], check=True)
    root = args.root.resolve()
    root.mkdir(parents=True, exist_ok=False)
    home = root / 'home'; home.mkdir()
    safe = root / 'safe-bin'; safe.mkdir()
    fixtures = root / 'fixtures'; fixtures.mkdir()
    for name in ['arecord', 'aplay', 'paplay', 'play', 'afplay', 'ffplay', 'rec', 'pw-play', 'pw-record', 'parec', 'sox', 'espeak', 'say']:
        shim = safe / name; shim.write_text(SHIM); shim.chmod(0o755)
    env = {'PATH': str(safe) + ':' + os.environ['PATH'], 'HOME': str(home), 'USERPROFILE': str(home),
           'TMPDIR': str(root), 'LANG': 'C.UTF-8', 'PYTHONDONTWRITEBYTECODE': '1', 'QA_ROOT': str(root),
           'PULSE_SERVER': 'unix:' + str(root / 'disabled-pulse'), 'PIPEWIRE_REMOTE': 'qa-disabled', 'DISPLAY': '',
           'DO_NOT_TRACK': '1', 'CODEBUDDY_TELEMETRY': 'false', 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
           'CODEBUDDY_PROVIDER': 'ollama', 'CODEBUDDY_PEER_PROVIDER': 'ollama', 'OLLAMA_HOST': args.ollama,
           'CODEBUDDY_MAX_CONTEXT': '8192', 'CODEBUDDY_PEER_MODEL': args.model, 'CODEBUDDY_OLLAMA_REASONING_EFFORT': args.reasoning_effort, 'GROK_MODEL': args.model, 'CODEBUDDY_SENSORY': 'true',
           'CODEBUDDY_SENSORY_TOKEN': 'synthetic-qa-only', 'BUDDY_SENSE_TOKEN': 'synthetic-qa-only',
           'CODEBUDDY_VOICE_CONVERSATION': 'true', 'CODEBUDDY_SPEECH_PYTHON': args.python,
           'CODEBUDDY_SPEECH_MODEL': args.whisper_model, 'CODEBUDDY_SPEECH_LOG_TRANSCRIPTS': 'true',
           'CODEBUDDY_TTS_VOICE': args.voice, 'CODEBUDDY_PIPER_BIN': args.piper,
           'CODEBUDDY_CONVERSATION_OUTPUT_DIR': str(root / 'output'), 'CODEBUDDY_CONVERSATION_TRACE_DIR': str(root / 'captures'), 'BUDDY_EAR_DEVICE': 'synthetic',
           'CODEBUDDY_COOKING_TIMERS': 'false', 'CODEBUDDY_REMINDERS': 'false', 'CODEBUDDY_PREFETCH': 'false'}
    manifest = []
    frozen = json.loads((args.fixtures / 'manifest.json').read_text()) if args.fixtures else None
    for index, (texts, pause, expected) in enumerate(CASES, 1):
        if frozen:
            previous = frozen[index - 1]
            target = fixtures / f'turn-{index}.wav'
            data = Path(previous['wav']).read_bytes()
            if hashlib.sha256(data).hexdigest() != previous['sha256']: raise AssertionError('fixture hash changed')
            target.write_bytes(data)
            manifest.append(dict(previous, wav=str(target)))
            continue
        parts = []
        for part, text in enumerate(texts):
            original = fixtures / f'{index}-{part}-piper.wav'; target = fixtures / f'{index}-{part}-16k.wav'
            subprocess.run([args.piper, '--model', args.voice, '--output_file', str(original)], input=text + '\n', text=True,
                           env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-i', str(original), '-ar', '16000', '-ac', '1', str(target)],
                           env=env, check=True)
            with wave.open(str(target), 'rb') as wav: parts.append(wav.readframes(wav.getnframes()))
        pcm = (bytes(int(pause * 32000))).join(parts)
        target = fixtures / f'turn-{index}.wav'
        with wave.open(str(target), 'wb') as wav:
            wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(16000); wav.writeframes(pcm)
        manifest.append({'turn': index, 'texts': texts, 'pause': pause, 'expected': expected, 'wav': str(target),
                         'sha256': hashlib.sha256(target.read_bytes()).hexdigest(), 'seconds': len(pcm) / 32000})
    (root / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    api, sensory = port(), port()
    env.update(CODEBUDDY_SENSORY_PORT=str(sensory), BUDDY_SENSE_BRIDGE_URL=f'ws://127.0.0.1:{sensory}')
    server_cmd = ['node', str(REPO / 'dist/cli-boot.js'), 'server', '--host', '127.0.0.1', '--port', str(api)]
    ear_cmd = [args.ear_python or args.python, '-B', str(REPO / 'buddy-vision/ear.py')]
    runtime_files = ['dist/cli-boot.js', 'dist/server/index.js', 'dist/sensory/conversation-detectors.js',
                     'dist/sensory/conversation-session.js', 'dist/sensory/conversation-stt.js', 'dist/sensory/conversation-reply.js',
                     'dist/sensory/resident-conversation.js', 'dist/sensory/voice-activity.js',
                     'buddy-vision/ear.py', 'scripts/voice-conversation/verify.py']
    source_hashes = {file: hashlib.sha256((REPO / file).read_bytes()).hexdigest() for file in runtime_files}
    (root / 'config.json').write_text(json.dumps({'server': server_cmd, 'ear': ear_cmd, 'env': env, 'runtimeSha256': source_hashes}, indent=2))
    processes = []; threads = []; lines = []; metrics = []; started = time.time()
    def launch(cmd, name):
        proc = subprocess.Popen(cmd, cwd=REPO, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, start_new_session=True)
        processes.append((proc, name))
        def pump():
            with (root / f'{name}.log').open('w') as output:
                for line in proc.stdout:
                    output.write(line); output.flush(); lines.append(line)
                    match = re.search(r'\[conversation\] turn (\{.*\})', line)
                    if match: metrics.append(dict(json.loads(match.group(1)), receivedAt=time.time()))
        thread = threading.Thread(target=pump); thread.start(); threads.append(thread)
        return proc
    def wait(predicate, timeout):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate(): return
            if any('[conversation] turn-error' in line or '[conversation] unavailable' in line for line in lines):
                raise RuntimeError('conversation failed: ' + ''.join(lines[-4:]))
            if any(proc.poll() is not None for proc, _ in processes): raise RuntimeError('resident process exited')
            time.sleep(.05)
        raise TimeoutError('resident deadline: ' + ''.join(lines[-8:]))
    result = {'passed': False}
    try:
        launch(server_cmd, 'server')
        wait(lambda: any('[conversation] ready ' in line for line in lines), 150)
        result['readinessMs'] = round((time.time() - started) * 1000)
        launch(ear_cmd, 'ear')
        wait(lambda: len(list((root / 'output').glob('*.wav'))) >= 1, 10)
        time.sleep(4)  # ready cue playback + echo tail, still file-only
        for fixture in manifest:
            count = len(metrics)
            (root / 'input.next').write_text(json.dumps({'id': fixture['turn'], 'wav': fixture['wav']}))
            (root / 'input.next').replace(root / 'input.json')
            wait(lambda: len(metrics) > count, 90)
            item = metrics[-1]
            item['answerCorrect'] = answer_is_correct(fixture['turn'], item.get('reply', ''), fixture['expected'])
            item['fixture'] = fixture['turn']
            print(json.dumps(item, ensure_ascii=False), flush=True)
            if not item['answerCorrect']: raise AssertionError(f'wrong response at turn {fixture["turn"]}: {item}')
            time.sleep(1.6)  # after playback-complete event, beyond conservative echo tail
        time.sleep(4)
        if len(metrics) != 10: raise AssertionError(f'lost or extra turns: {len(metrics)}')
        if any('[conversation] turn-error' in line or '[conversation] duration-limit' in line for line in lines):
            raise AssertionError('turn failure or truncation')
        capture_events = [json.loads(line) for line in (root / 'capture.jsonl').read_text().splitlines()]
        incomplete = []
        for fixture, item in zip(manifest, metrics):
            with wave.open(fixture['wav'], 'rb') as wav: pcm = wav.readframes(wav.getnframes())
            with wave.open(str(root / 'captures' / f'turn-{fixture["turn"]}.wav'), 'rb') as wav:
                captured = wav.readframes(wav.getnframes())
            active = [i for i in range(0, len(pcm), 2) if abs(int.from_bytes(pcm[i:i+2], 'little', signed=True)) > 300]
            useful = pcm[active[0]:active[-1]+2]
            item['captureComplete'] = useful in captured
            nonzero = [i for i in range(0, len(pcm), 2) if pcm[i:i+2] != b'\0\0']
            canonical = bytes(9600) + pcm[nonzero[0]:nonzero[-1]+2] + bytes(6400)
            item['captureBitIdentical'] = captured == canonical
            if not item['captureComplete'] or not item['captureBitIdentical']: incomplete.append(fixture['turn'])
            input_end = next(event['inputEnd'] for event in capture_events if event['id'] == fixture['turn'])
            item['inputEndToOutputMs'] = round(item['outputAtMs'] - input_end * 1000)
        if incomplete: raise AssertionError(f'truncated turns {incomplete}')
        result['echoCaptures'] = len((root / 'echo.jsonl').read_text().splitlines())
        if result['echoCaptures'] != 11: raise AssertionError('missing playback echo injections')
        result.update(passed=True, turns=metrics, elapsedSeconds=round(time.time() - started, 3))
    finally:
        # Stop the ear first: its finally sends conversation_stop, cancelling pending work.
        for proc, name in reversed(processes):
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGINT)
                try: proc.wait(timeout=5)
                except subprocess.TimeoutExpired: os.killpg(proc.pid, signal.SIGKILL); proc.wait()
        for thread in threads: thread.join(timeout=3)
        for proc, _ in processes:
            try: os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError: pass
        result['processes'] = [{'name': name, 'pid': proc.pid, 'exit': proc.returncode} for proc, name in processes]
        result['turns'] = metrics
        (root / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2))
        print('PASS' if result['passed'] else 'FAIL', root, flush=True)
    if not result['passed']: raise SystemExit(1)

if __name__ == '__main__': main()
