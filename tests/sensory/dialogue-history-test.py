"""Numeric history extraction must not leak text or confuse -1 with zero."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('history', Path(__file__).parents[2] / 'scripts/voice-bench/history-summary.py')
history = importlib.util.module_from_spec(spec)
spec.loader.exec_module(history)


class HistoryTests(unittest.TestCase):
    def test_dedup_missing_and_private_words(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            line = json.dumps(dict(timestamp='2026-11-01T12:00:00Z', message='[voice] phase latency: prompt=0ms providerDelta=10ms generation=-1ms semantic=-1ms safeRelease=14ms contentAudio=15ms'))
            (root / 'codebuddy.log').write_text(line + '\n' + json.dumps(dict(timestamp='2026-11-01T12:00:00Z', message='private words never exported')))
            (root / 'codebuddy.1.log').write_text(line)
            turns = root / 'voice-turns.jsonl'
            turns.write_text(json.dumps(dict(ts='2026-11-01T12:00:00Z', heard='private heard', reply='private reply')))
            result = history.summarize(root, turns)
            self.assertEqual(result['cohorts']['voice_phase'], 1)
            self.assertEqual(result['metrics']['voice_phase_prompt']['median'], 0)
            self.assertEqual(result['metrics']['voice_phase_deltaToContentRequest']['median'], 5)
            self.assertNotIn('voice_phase_generation', result['metrics'])
            self.assertEqual(result['completedJournal']['n'], 1)
            self.assertNotIn('private', json.dumps(result))

    def test_percentile_rank_and_even_median(self):
        self.assertEqual(history.stats(list(range(1, 11))), dict(n=10, median=5.5, p90=9))
        self.assertEqual(history.stats([]), dict(n=0, median=None, p90=None))


if __name__ == '__main__':
    unittest.main()
