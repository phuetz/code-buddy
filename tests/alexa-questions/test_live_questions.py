"""Vrai serveur Lisa + WS Android + ASK SDK + récepteur HMAC, aucun compte réel."""
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

from test_questions import skill, envelope, user_event
from test_terminal import receiver, ROOT
import lisa_config


class LiveQuestionsTests(unittest.TestCase):
    def test_android_echo_first_answer_expiry_and_guards(self):
        messages = queue.Queue()
        logs = []
        deferred = []
        environment = {key: os.environ[key] for key in ('PATH', 'HOME', 'TMPDIR') if key in os.environ}
        environment.update({'NODE_ENV': 'test', 'NO_COLOR': '1'})
        child = subprocess.Popen(['node', '--import', 'tsx', 'tests/alexa-questions/live-server.mts'],
            cwd=ROOT, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        def collect():
            for line in child.stdout:
                logs.append(line.rstrip())
                if line.startswith('QA_JSON='):
                    messages.put(json.loads(line[8:]))
        reader = threading.Thread(target=collect, daemon=True)
        reader.start()
        def command(**data):
            child.stdin.write(json.dumps(data) + '\n')
            child.stdin.flush()
        def wait(predicate, timeout=30):
            for index, value in enumerate(deferred):
                if predicate(value):
                    return deferred.pop(index)
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    msg = messages.get(timeout=0.1)
                    if predicate(msg):
                        return msg
                    deferred.append(msg)
                except queue.Empty:
                    if child.poll() is not None:
                        raise AssertionError('Serveur sorti : ' + '\n'.join(logs[-12:]))
            raise AssertionError('Délai du banc : ' + '\n'.join(logs[-12:]))
        def next_question(**args):
            command(action=args.pop('action', 'confirm'), **args)
            return wait(lambda x: x.get('frame', {}).get('type') == 'confirmation_required')['frame']['payload']
        timings = {}
        server = None
        try:
            ready = wait(lambda x: x.get('ready'))
            root = Path(ready['root'])
            with patch.dict(os.environ, {'CODEBUDDY_ALEXA_QUESTIONS': 'true',
                    'CODEBUDDY_ALEXA_QUESTIONS_SERVER_PORT': str(ready['port'])}), \
                    patch.object(receiver, 'DOSSIER', root), patch.object(receiver, 'JOURNAL', root / 'receiver.log'), \
                    patch.object(receiver, 'lire_secret', return_value=b'fixture-question-hmac-not-a-real-secret'):
                receiver._recents.clear()
                server = receiver.ThreadingHTTPServer(('127.0.0.1', 0), receiver.Gestionnaire)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                url = f'http://127.0.0.1:{server.server_port}/alexa/entree'
                def post(payload, signature=True, direct=False):
                    raw = json.dumps(payload).encode()
                    stamp = str(int(time.time()))
                    headers = {'Content-Type': 'application/json'}
                    if signature:
                        headers.update({'X-Lisa-Horodatage': stamp, 'X-Lisa-Signature':
                            '0' * 64 if signature == 'wrong' else receiver.signature(b'fixture-question-hmac-not-a-real-secret', stamp, raw)})
                    target = f'http://127.0.0.1:{ready["port"]}/api/alexa/questions/reponse' if direct else url
                    try:
                        response = urllib.request.urlopen(urllib.request.Request(target, raw, headers), timeout=2)
                    except urllib.error.HTTPError as error:
                        response = error
                    with response:
                        return response.code, json.load(response)
                def touch(q, refresh=False):
                    env = user_event('refresh' if refresh else 'answer')
                    env['request']['token'] = 'lisa-question:' + q['id']
                    env['request']['arguments'][2] = q['id']
                    before = time.perf_counter()
                    result = skill.lambda_handler(env, None)['response']
                    elapsed = (time.perf_counter() - before) * 1000
                    timings['refresh' if refresh else 'touch-' + str(len(timings))] = round(elapsed, 3)
                    self.assertLess(elapsed, 1000)
                    return result
                def timed_skill(env, name):
                    before = time.perf_counter()
                    result = skill.lambda_handler(env, None)['response']
                    timings[name] = round((time.perf_counter() - before) * 1000, 3)
                    self.assertLess(timings[name], 1000)
                    return result
                with patch.object(lisa_config, 'URL', url), patch.object(lisa_config, 'SECRET', 'fixture-question-hmac-not-a-real-secret'):
                    q = next_question()
                    self.assertEqual(q['classe'], 'irreversible')
                    payload = {'question': q['id'], 'choix': 'yes', 'mode': 'toucher'}
                    for direct in (False, True):
                        for signature in (False, 'wrong'):
                            self.assertEqual(post(payload, signature, direct)[0], 401)
                    self.assertEqual(post({**payload, 'mode': 'voix'})[1]['status'], 'voice_forbidden')
                    self.assertEqual(post({**payload, 'question': '22222222-2222-4222-8222-222222222222'})[1]['status'], 'unknown')
                    for screen in (True, False):
                        result = timed_skill(envelope('QuestionsIntent', screen), 'open-screen-' + str(screen))
                        self.assertEqual(bool(result.get('directives')), screen, (result, receiver.lire_question()))
                    launch = envelope('QuestionsIntent', True)
                    launch['request'] = {'type': 'LaunchRequest', 'requestId': 'launch-live', 'locale': 'fr-FR'}
                    self.assertTrue(timed_skill(launch, 'launch')['directives'])
                    self.assertIn('enregistrée', touch(q)['outputSpeech']['ssml'])
                    wait(lambda x: x.get('frame', {}).get('type') == 'confirmation_resolved')
                    self.assertTrue(wait(lambda x: 'result' in x)['result']['confirmed'])
                    self.assertEqual(post(payload)[1]['status'], 'already_answered')
                    command(action='android', id=q['id'], choix='no')
                    wait(lambda x: x.get('frame', {}).get('error', {}).get('code') == 'ALREADY_ANSWERED')
                    self.assertEqual(json.loads((root / 'questions.json').read_text())['questions'][-1]['answer']['source'], 'alexa-touch')

                    q = next_question()
                    command(action='android', id=q['id'], choix='no')
                    wait(lambda x: x.get('frame', {}).get('type') == 'confirmation_resolved')
                    self.assertFalse(wait(lambda x: 'result' in x)['result']['confirmed'])
                    self.assertIn('déjà répondue', json.dumps(touch(q, refresh=True), ensure_ascii=False))
                    self.assertIn('déjà répondue', touch(q)['outputSpeech']['ssml'])

                    q = next_question(classe='argent')
                    self.assertEqual(post({'question': q['id'], 'choix': 'yes', 'mode': 'toucher'})[1]['status'], 'money_forbidden')
                    self.assertEqual(post({'question': q['id'], 'choix': 'yes', 'mode': 'voix'})[1]['status'], 'money_forbidden')
                    command(action='android', id=q['id'], choix='no')
                    wait(lambda x: 'result' in x)

                    q = next_question(timeout='120')
                    self.assertFalse(wait(lambda x: 'result' in x)['result']['confirmed'])
                    self.assertEqual(post({'question': q['id'], 'choix': 'yes', 'mode': 'toucher'})[1]['status'], 'expired')

                    q = next_question(action='info', timeout='10000')
                    self.assertEqual(q['classe'], 'info')
                    env = envelope('ReponseQuestionIntent', True, {'choix': {'name': 'choix', 'value': '1'}})
                    env['session']['attributes'] = {'lisa_question_id': q['id']}
                    result = timed_skill(env, 'voice-info')
                    self.assertIn('enregistrée', result['outputSpeech']['ssml'])
                    info = wait(lambda x: 'infoResult' in x)['infoResult']
                    self.assertTrue(info['success'])
                    self.assertEqual(json.loads(info['output']), {'Couleur': 'Bleu'})
                server.shutdown()
                server.server_close()
                thread.join(2)
                server = None
                self.assertFalse(thread.is_alive())
            command(action='close')
            closed = wait(lambda x: x.get('closed'))
            self.assertEqual(closed['storeMode'], 0o600)
            self.assertFalse(closed['listening'])
            self.assertTrue(closed['wsClosed'])
            self.assertEqual(child.wait(timeout=15), 0)
            self.assertFalse(root.exists())
            print('PARCOURS_QUESTIONS_MS=' + json.dumps(timings, sort_keys=True))
            print('PREUVE_QUESTIONS=' + json.dumps({'nodeExit': 0, 'androidNativeProtocol': True, 'pwaEnabled': False,
                'firstEchoThenAndroid': True, 'firstAndroidThenEcho': True, 'expiry': True, 'moneyVeto': True,
                'voiceVeto': True, 'infoVoice': True, 'missingFalseHmac': True, 'listenersClosed': True, 'storeMode': '0600'}))
        finally:
            if server:
                server.shutdown()
                server.server_close()
            if child.poll() is None:
                try:
                    command(action='close')
                    child.wait(timeout=15)
                except (BrokenPipeError, subprocess.TimeoutExpired):
                    child.terminate()  # Only our own Popen child.
                    child.wait(timeout=10)
            reader.join(2)
            child.stdin.close()
            child.stdout.close()
            output = os.environ.get('CODEBUDDY_QUESTIONS_QA_LOG')
            if output:
                Path(output).write_text('\n'.join(logs) + '\n')


if __name__ == '__main__':
    unittest.main()
