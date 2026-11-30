"""Gardes du lanceur speech-to-speech : à exécuter avec le Python du venv du moteur."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

from speech_to_speech.speech_languages import SpeechLanguageCapabilities
from speech_to_speech.TTS.pocket_tts_handler import PocketTTSHandler

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('s2s_local', ROOT / 'scripts/reachy/s2s_local.py')
s2s_local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s2s_local)


def unit(handler, languages, supported):
    service = SimpleNamespace(tts_language_capabilities=SpeechLanguageCapabilities(languages=frozenset(languages)),
                              tts_supported_languages=supported)
    return SimpleNamespace(handlers=[object(), handler], service=service)


class S2SLocal(unittest.TestCase):
    def test_pocket_accepts_exactly_its_loaded_language(self):
        pocket = PocketTTSHandler.__new__(PocketTTSHandler)
        self.assertEqual(s2s_local._pocket_session_languages(unit(pocket, {'fr'}, set())).service.tts_supported_languages, {'fr'})

    def test_other_backends_and_explicit_sets_are_untouched(self):
        self.assertEqual(s2s_local._pocket_session_languages(unit(object(), {'fr'}, set())).service.tts_supported_languages, set())
        pocket = PocketTTSHandler.__new__(PocketTTSHandler)
        self.assertEqual(s2s_local._pocket_session_languages(unit(pocket, {'fr'}, {'en'})).service.tts_supported_languages, {'en'})

    def test_only_loopback_serve(self):
        self.assertEqual(s2s_local._guard(['serve', '--port', '1']), ['serve', '--port', '1', '--host', '127.0.0.1'])
        for argv in (['local'], ['serve', '--host', '0.0.0.0'], ['serve', '--host=::'], ['talk', '--url', 'ws://x']):
            with self.assertRaises(SystemExit):
                s2s_local._guard(list(argv))


if __name__ == '__main__':
    unittest.main()
