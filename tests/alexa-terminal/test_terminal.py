"""Real ASK SDK envelopes, HMAC HTTP and public-state fixtures; no real credentials."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SKILL = Path(os.environ.get('LISA_SKILL_COPY', ROOT / '_qa/alexa-terminal/skill'))


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


receiver = load('receiver_fixture', Path(os.environ.get('LISA_RECEIVER_COPY', ROOT / 'livrables/recepteur.py')))


class ReceiverTests(unittest.TestCase):
    def test_real_http_signed_reads_fleet_inbox_and_readonly_guarantee(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(receiver, 'DOSSIER', root), patch.object(receiver, 'BOITE', root / 'boite.jsonl'), \
                    patch.object(receiver, 'JOURNAL', root / 'journal.log'), patch.object(receiver, 'lire_secret', return_value=b'fictif'):
                receiver._vus.clear()
                receiver._recents.clear()
                server = receiver.ThreadingHTTPServer(('127.0.0.1', 0), receiver.Gestionnaire)
                thread = threading.Thread(target=server.serve_forever, daemon=True)
                thread.start()
                url = f'http://127.0.0.1:{server.server_port}'

                def post(data, sign=True, path='/alexa/entree'):
                    body = json.dumps(data).encode()
                    stamp = str(int(time.time()))
                    headers = {'X-Lisa-Horodatage': stamp, 'X-Lisa-Signature': receiver.signature(b'fictif', stamp, body)} if sign else {}
                    if sign == 'wrong':
                        headers['X-Lisa-Signature'] = '0' * 64
                    try:
                        with urllib.request.urlopen(urllib.request.Request(url + path, body, headers), timeout=2) as response:
                            return response.status, json.load(response)
                    except urllib.error.HTTPError as error:
                        return error.code, json.load(error)

                try:
                    self.assertEqual(post({'lecture': 'etat'}, sign=False)[0], 401)
                    self.assertEqual(post({'lecture': 'etat'}, sign='wrong')[0], 401)
                    self.assertEqual(post({'lecture': 'secret'})[0], 400)
                    self.assertEqual(post({'lecture': '../secret'})[0], 400)
                    self.assertEqual(post({'lecture': 'etat', 'texte': 'interdit'})[0], 400)
                    self.assertEqual(post({'lecture': 'etat'}, path='/secret')[0], 404)
                    self.assertEqual(post([])[0], 400)
                    before = {p.name: p.read_bytes() for p in root.iterdir()}
                    self.assertEqual(post({'lecture': 'reponse'})[1]['donnees'], {})
                    self.assertEqual({p.name: p.read_bytes() for p in root.iterdir()}, before)
                    self.assertEqual(post({'texte': 'Contrôle témoin', 'requete': 'lisa'})[0], 200)
                    order = {'destination': 'flotte', 'texte': 'Vérifier le témoin', 'requete': 'flotte', 'locale': 'fr-FR'}
                    self.assertEqual(post(order)[0], 200)
                    self.assertEqual(post(order)[0], 409)
                    self.assertEqual(json.loads((root / 'boite.jsonl').read_text())['source'], 'alexa:lisa-maison')
                    fleet = json.loads((root / 'flotte.jsonl').read_text())
                    self.assertEqual(fleet['source'], 'alexa:flotte')
                    self.assertFalse(fleet['lu'])
                    self.assertEqual((root / 'flotte.jsonl').stat().st_mode & 0o777, 0o600)
                    self.assertNotIn(order['texte'], (root / 'journal.log').read_text())
                finally:
                    server.shutdown()
                    server.server_close()
                    thread.join(2)
                self.assertFalse(thread.is_alive())

    def test_signed_read_allowlist_and_truncated_response(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(receiver, 'DOSSIER', root):
                (root / 'reponses.jsonl').write_text('{"a":{"texte":"Bonjour","ordre":1}}\n{"b":', encoding='utf8')
                self.assertEqual(receiver.lire_prepare('reponse')['requete'], 'a')
                self.assertRaises(ValueError, receiver.lire_prepare, '../secret')
                self.assertRaises(ValueError, receiver.lire_prepare, 'secret')
        body = b'{"lecture":"reponse"}'
        stamp = str(int(time.time()))
        self.assertEqual(receiver.verifier_signature({}, body, b'fictif', time.time())[0], 401)
        self.assertEqual(receiver.verifier_signature({'X-Lisa-Horodatage': stamp, 'X-Lisa-Signature': 'wrong'}, body, b'fictif', time.time())[0], 401)
        headers = {'X-Lisa-Horodatage': stamp, 'X-Lisa-Signature': receiver.signature(b'fictif', stamp, body)}
        self.assertEqual(receiver.verifier_signature(headers, body, b'fictif', time.time())[0], 200)
        for stamp in ('nan', 'inf', '1'):
            headers = {'X-Lisa-Horodatage': stamp, 'X-Lisa-Signature': receiver.signature(b'fictif', stamp, body)}
            self.assertNotEqual(receiver.verifier_signature(headers, body, b'fictif', time.time())[0], 200)


class StateTests(unittest.TestCase):
    def test_missing_closed_stale_and_multiple_steps_count_lots_and_atomic_output(self):
        state = load('public_state', ROOT / 'scripts/alexa-etat-court.py')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for relative in ['lot/auteur', 'lot/revue', 'clos/auteur', 'vieux/auteur']:
                folder = root / relative
                folder.mkdir(parents=True)
                path = folder / 'etat.json'
                path.write_text('{"status":"running"}')
                if relative.startswith('vieux'):
                    os.utime(path, (1, 1))
            (root / 'clos/CLOTURE.json').write_text('{"status":"released-by-pilot"}')
            report = root / 'lot/revue/RAPPORT.md'
            report.write_text('## Verdict\nPRÊT\n\nAutre donnée fictive privée.')
            result = state.construire(root, {'lot': 'Télécommande Alexa'}, '', time.time())
            self.assertEqual(result['actifs'], 1)
            self.assertEqual(result['verdicts'], [{'nom': 'Télécommande Alexa', 'verdict': 'PRÊT'}])
            output = root / 'public/etat-court.json'
            state.ecrire_atomique(output, result)
            self.assertEqual(json.loads(output.read_text()), result)
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertEqual([p.name for p in output.parent.iterdir()], ['etat-court.json'])

    def test_sensitive_fields_and_unapproved_names_never_leave_the_house(self):
        state = load('public_state', ROOT / 'scripts/alexa-etat-court.py')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, data in [('lot-secret-client', {'status': 'running', 'token': 'SECRET-FICTIF', 'client': 'CCAS-FICTIF'}),
                               ('lot-public', {'status': 'reported-awaiting-pilot-review', 'verdict': 'PRÊT', 'path': '/home/secret'}),
                               ('lot-failed', {'status': 'failed', 'verdict': 'NON LIVRÉ'})]:
                folder = root / name / 'auteur'
                folder.mkdir(parents=True)
                (folder / 'etat.json').write_text(json.dumps(data))
            result = state.construire(root, {'lot-public': 'Télécommande Alexa'}, 'Claude 45 % ; chemin /secret 99 % ; ChatGPT 72 %', time.time())
            output = json.dumps(result, ensure_ascii=False)
            for forbidden in ['SECRET', 'CCAS', '/home', '/secret', 'lot-secret-client', 'token', 'client', 'Claude', 'ChatGPT']:
                self.assertNotIn(forbidden, output)
            self.assertEqual(result['actifs'], 1)
            self.assertIn('Télécommande Alexa', output)
            self.assertEqual([q['pourcent'] for q in result['quotas']], [45, 72])
            self.assertTrue(3 <= len(result['lignes']) <= 5)


if __name__ == '__main__':
    unittest.main()
