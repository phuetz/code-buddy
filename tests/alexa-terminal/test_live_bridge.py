"""Real JS writer -> signed HTTP -> ASK SDK, plus fleet deposit and state CLI."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from test_skill import MemoryS3, envelope, skill
from test_terminal import ROOT, receiver
import lisa_config


class LiveBridgeTests(unittest.TestCase):
    def test_prepared_terminal_and_state_and_remote_control(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            javascript = """
import { createAlexaResponseWriter } from './src/sensory/alexa-responses.ts';
import { makeAlexaConversation } from './src/sensory/alexa-conversation.ts';
const publish = createAlexaResponseWriter({ CODEBUDDY_ALEXA_RESPONSES: 'true', CODEBUDDY_ALEXA_RESPONSES_PATH: process.env.TEST_RESPONSE_PATH });
const respond = makeAlexaConversation({ publish, think: async () => '<speak>**Bonjour** Patrice.</speak>',
  remember: async () => {}, voiceActive: async () => true, speak: async () => true, telegram: async () => true }, 'voice');
await respond({ requete: 'requete-pont', texte: 'Message témoin', source: 'alexa:lisa-maison' });
"""
            subprocess.run(['node', '--import', 'tsx', '--input-type=module', '-e', javascript], cwd=ROOT,
                           env={**os.environ, 'TEST_RESPONSE_PATH': str(root / 'reponses.jsonl')}, check=True, timeout=15)
            folder = root / 'lots/temoin/auteur'
            folder.mkdir(parents=True)
            (folder / 'etat.json').write_text('{"status":"running","secret":"NE-PAS-TRANSMETTRE"}')
            (root / 'noms.json').write_text('{"temoin":"Télécommande Alexa"}')
            (root / 'quotas.txt').write_text('ChatGPT 42 %')
            subprocess.run(['python3', str(ROOT / 'scripts/alexa-etat-court.py'), '--partage', str(root / 'lots'),
                            '--noms', str(root / 'noms.json'), '--quotas', str(root / 'quotas.txt'),
                            '--sortie', str(root / 'etat-court.json')], check=True, timeout=10)
            with patch.object(receiver, 'DOSSIER', root), patch.object(receiver, 'BOITE', root / 'boite.jsonl'), \
                    patch.object(receiver, 'JOURNAL', root / 'journal.log'), patch.object(receiver, 'lire_secret', return_value=b'cle-fictive-test'):
                receiver._vus.clear()
                receiver._recents.clear()
                server = receiver.ThreadingHTTPServer(('127.0.0.1', 0), receiver.Gestionnaire)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                timings = {}
                try:
                    with patch.object(lisa_config, 'URL', f'http://127.0.0.1:{server.server_port}/'), \
                            patch.dict(os.environ, {'S3_PERSISTENCE_BUCKET': 'bucket-fictif'}), \
                            patch('lisa_terminal.boto3.client', return_value=MemoryS3()):
                        for name, screen, expected in [
                            ('DerniereReponseIntent', False, 'Bonjour Patrice.'),
                            ('DerniereReponseIntent', False, 'pas de nouvelle réponse'),
                            ('EtatFlotteIntent', True, '1 lots actifs.'),
                            ('EtatFlotteIntent', False, '1 lots actifs.'),
                            ('FlotteIntent', False, 'transmis à la flotte'),
                        ]:
                            started = time.perf_counter()
                            response = skill.lambda_handler(envelope(name, screen, {'ordre': {'name': 'ordre', 'value': 'Vérifier le témoin'}}), None)['response']
                            elapsed = time.perf_counter() - started
                            timings[f'{name}-{len(timings)}'] = round(elapsed * 1000, 3)
                            self.assertLess(elapsed, 1)
                            self.assertIn(expected, response['outputSpeech']['ssml'])
                            if name == 'EtatFlotteIntent':
                                self.assertEqual(bool(response.get('directives')), screen)
                                self.assertNotIn('NE-PAS-TRANSMETTRE', json.dumps(response))
                    self.assertFalse((root / 'boite.jsonl').exists())
                    self.assertEqual(json.loads((root / 'flotte.jsonl').read_text())['source'], 'alexa:flotte')
                    print('PARCOURS_LOCAL_MS=' + json.dumps(timings, sort_keys=True))
                finally:
                    server.shutdown()
                    server.server_close()
                    thread.join(2)
                self.assertFalse(thread.is_alive())


if __name__ == '__main__':
    unittest.main()
