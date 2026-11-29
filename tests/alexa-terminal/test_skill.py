import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import time
import types
import threading
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

from botocore.exceptions import ClientError

ROOT = Path(__file__).resolve().parents[2]
SKILL = Path(os.environ.get('LISA_SKILL_COPY', ROOT / '_qa/alexa-terminal/skill'))
sys.path.insert(0, str(SKILL / 'lambda'))
# Never import the real lisa_config, even by accident.
sys.modules['lisa_config'] = types.SimpleNamespace(URL='https://maison.example.test/alexa/entree', SECRET='cle-fictive-test', DELAI_S=2)
spec = importlib.util.spec_from_file_location('skill_fixture', SKILL / 'lambda/lambda_function.py')
skill = importlib.util.module_from_spec(spec)
spec.loader.exec_module(skill)


def envelope(intent, screen=False, slots=None, request='req-fictive'):
    return {'version': '1.0', 'session': {'new': True, 'sessionId': 'session-fictive',
            'application': {'applicationId': 'app-fictive'}, 'user': {'userId': 'user-fictif'}},
            'context': {'System': {'application': {'applicationId': 'app-fictive'},
                         'user': {'userId': 'user-fictif'}, 'device': {'deviceId': 'echo-fictif',
                         'supportedInterfaces': {'Alexa.Presentation.APL': {}} if screen else {}}}},
            'request': {'type': 'IntentRequest', 'requestId': request, 'timestamp': '2026-11-07T10:00:00Z',
                        'locale': 'fr-FR', 'intent': {'name': intent, 'slots': slots or {}}}}


class MemoryS3:
    def __init__(self):
        self.body = None
        self.version = 0
        self.lock = threading.Lock()

    def get_object(self, **kwargs):
        with self.lock:
            if self.body is None:
                raise ClientError({'Error': {'Code': 'NoSuchKey'}}, 'GetObject')
            return {'Body': io.BytesIO(self.body), 'ETag': str(self.version)}

    def put_object(self, **kwargs):
        with self.lock:
            valid = (kwargs.get('IfNoneMatch') == '*' and self.body is None or
                     kwargs.get('IfMatch') == str(self.version) and self.body is not None)
            if not valid:
                raise ClientError({'Error': {'Code': 'PreconditionFailed'}, 'ResponseMetadata': {'HTTPStatusCode': 412}}, 'PutObject')
            self.body = kwargs['Body']
            self.version += 1


class SkillTests(unittest.TestCase):
    def test_new_handlers_model_and_apl_manifest(self):
        self.assertTrue(hasattr(skill, 'DerniereReponse'))
        model = json.loads((SKILL / 'skill-package/interactionModels/custom/fr-FR.json').read_text())
        intents = {i['name']: i for i in model['interactionModel']['languageModel']['intents']}
        for name in ['FlotteIntent', 'DerniereReponseIntent', 'EtatFlotteIntent']:
            self.assertGreater(len(intents[name]['samples']), 1)
        manifest = json.loads((SKILL / 'skill-package/skill.json').read_text())
        self.assertIn({'type': 'ALEXA_PRESENTATION_APL'}, manifest['manifest']['apis']['custom']['interfaces'])

    def test_fleet_deposits_only_and_confirms_under_one_second(self):
        start = time.perf_counter()
        with patch('lisa_terminal.envoyer', return_value={'ok': True}) as send:
            result = skill.lambda_handler(envelope('FlotteIntent', slots={'ordre': {'name': 'ordre', 'value': 'vérifier le lot témoin'}}), None)
        self.assertIn('transmis à la flotte', result['response']['outputSpeech']['ssml'])
        self.assertEqual(send.call_args[0][0]['destination'], 'flotte')
        self.assertLess(time.perf_counter() - start, 1)

    def test_last_answer_said_once_across_sessions_and_escaped(self):
        s3 = MemoryS3()
        data = {'ok': True, 'donnees': {'requete': 'req-source', 'texte': 'Bonjour & prêt.', 'ordre': 1}}
        with patch.dict(os.environ, {'S3_PERSISTENCE_BUCKET': 'bucket-fictif'}), \
                patch('lisa_terminal.envoyer', return_value=data), patch('lisa_terminal.boto3.client', return_value=s3):
            start = time.perf_counter()
            first = skill.lambda_handler(envelope('DerniereReponseIntent'), None)
            second = skill.lambda_handler(envelope('DerniereReponseIntent', request='autre-session'), None)
        self.assertIn('Bonjour &amp; prêt.', first['response']['outputSpeech']['ssml'])
        self.assertNotIn('Bonjour', second['response']['outputSpeech']['ssml'])
        self.assertIn('nouvelle réponse', second['response']['outputSpeech']['ssml'])
        self.assertLess(time.perf_counter() - start, 1)

    def test_state_with_screen_and_text_fallback_under_one_second(self):
        data = {'ok': True, 'donnees': {'texte': 'Deux lots actifs.', 'lignes': ['2 lots actifs.', 'Télécommande : PRÊT.', 'Quota 1 : 45 % utilisé.']}}
        with patch('lisa_terminal.envoyer', return_value=data):
            for screen in [True, False]:
                start = time.perf_counter()
                result = skill.lambda_handler(envelope('EtatFlotteIntent', screen), None)['response']
                self.assertLess(time.perf_counter() - start, 1)
                self.assertIn('Deux lots actifs.', result['outputSpeech']['ssml'])
                directives = result.get('directives', [])
                self.assertEqual(len(directives), int(screen))
                if screen:
                    self.assertEqual(directives[0]['type'], 'Alexa.Presentation.APL.RenderDocument')
                    self.assertEqual(directives[0]['document']['type'], 'APL')
                    self.assertNotIn('IA', json.dumps(directives))

    def test_pending_answers_newest_first_each_once_and_conditional_sdk_parameters(self):
        import boto3
        import lisa_terminal
        client = boto3.client('s3', aws_access_key_id='fictif', aws_secret_access_key='fictif', region_name='eu-west-1')
        fields = client.meta.service_model.operation_model('PutObject').input_shape.members
        self.assertIn('IfMatch', fields)
        self.assertIn('IfNoneMatch', fields)
        s3 = MemoryS3()
        rows = [{'requete': 'nouvelle', 'texte': 'Réponse nouvelle'}, {'requete': 'ancienne', 'texte': 'Réponse ancienne'}]
        data = {'ok': True, 'donnees': {**rows[0], 'reponses': rows}}
        with patch.dict(os.environ, {'S3_PERSISTENCE_BUCKET': 'bucket-fictif'}), \
                patch('lisa_terminal.envoyer', return_value=data), patch('lisa_terminal.boto3.client', return_value=s3):
            for expected in ['Réponse nouvelle', 'Réponse ancienne', 'pas de nouvelle réponse']:
                result = skill.lambda_handler(envelope('DerniereReponseIntent'), None)
                self.assertIn(expected, result['response']['outputSpeech']['ssml'])
        self.assertNotIn('nouvelle', s3.body.decode())
        self.assertNotIn('Réponse', s3.body.decode())

    def test_concurrent_readers_claim_once_and_corrupt_memory_stops_speech(self):
        import lisa_terminal
        s3 = MemoryS3()
        candidates = [{'requete': 'simultanee', 'texte': 'Une seule fois'}]
        with patch.dict(os.environ, {'S3_PERSISTENCE_BUCKET': 'bucket-fictif'}), patch('lisa_terminal.boto3.client', return_value=s3):
            with ThreadPoolExecutor(max_workers=2) as executor:
                results = list(executor.map(lambda _: lisa_terminal.reserver_reponse(candidates), range(2)))
            self.assertEqual(results.count('Une seule fois'), 1)
            s3.body = b'{"dites":'
            self.assertRaises(ValueError, lisa_terminal.reserver_reponse, candidates)

    def test_network_failure_and_missing_persistence_fail_closed(self):
        with patch('lisa_terminal.envoyer', return_value=None):
            for name in ['EtatFlotteIntent', 'DerniereReponseIntent', 'FlotteIntent']:
                result = skill.lambda_handler(envelope(name, slots={'ordre': {'name': 'ordre', 'value': 'témoin'}}), None)
                self.assertIn('instant', result['response']['outputSpeech']['ssml'])
        with patch.dict(os.environ, {}, clear=True), patch('lisa_terminal.envoyer', return_value={'ok': True, 'donnees': {'requete': 'r', 'texte': 'À réserver'}}):
            result = skill.lambda_handler(envelope('DerniereReponseIntent'), None)
            self.assertNotIn('À réserver', result['response']['outputSpeech']['ssml'])


if __name__ == '__main__':
    unittest.main()
