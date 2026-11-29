import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('score', Path(__file__).parents[2] / 'scripts/voice-bench/stt-score.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Scores(unittest.TestCase):
    def test_negation_name_and_number_are_not_hidden_by_average(self):
        data = {'engine': 'sherpa-rs', 'memory': {}, 'rows': [
            {'id': 1, 'pass': 0, 'engine': 'sherpa-rs', 'text': 'Lisa supprime deux fichiers', 'cold': True, 'decodeMs': 200},
        ]}
        result = m.score(data, [('act', ('Lisa ne supprime pas trois fichiers.',))])
        self.assertEqual(result['critical_lexical_differences'][0]['missing_lexemes'], ['ne', 'pas', 'trois'])
        self.assertGreater(result['lexical_wer'], 0)
        self.assertIsNone(result['warm_file_decode']['p50_ms'])

    def test_fallback_and_empty_output_are_failures(self):
        data = {'engine': 'sherpa-rs', 'memory': {}, 'rows': [
            {'id': 1, 'pass': 0, 'engine': 'faster-whisper', 'text': '', 'decodeMs': 200},
        ]}
        result = m.score(data, [('act', ('Bonjour Lisa.',))])
        self.assertEqual(result['effective_engine_mismatch'], 1)
        self.assertEqual(result['nonempty'], 0)
        self.assertEqual(result['lexical_wer'], 1)


if __name__ == '__main__':
    unittest.main()
