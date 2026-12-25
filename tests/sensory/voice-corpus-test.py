#!/usr/bin/env python3
"""Integration checks for generated, synthetic voice inputs."""
import json
import shutil
import subprocess
import tempfile
import unittest
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class CorpusTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which('espeak-ng') and shutil.which('ffmpeg'),
                         'Génération du corpus : espeak-ng et ffmpeg requis')
    def test_generated_audio_boundaries_and_calibration(self):
        with tempfile.TemporaryDirectory(prefix='voice-corpus-') as tmp:
            out = Path(tmp) / 'corpus'
            subprocess.run(['python3', str(ROOT / 'scripts/voice-bench/generate-corpus.py'), str(out)], check=True, capture_output=True)
            entries = [json.loads(line) for line in (out / 'manifest.jsonl').read_text().splitlines()]
            self.assertEqual(len(entries), 30)
            self.assertEqual(sum(x['category'] == 'act' for x in entries), 15)
            for item in entries:
                with wave.open(str(out / item['file'])) as wav:
                    self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()), (1, 2, 16000))
                    self.assertGreaterEqual(item['speech_start_sample'], 16000)
                    self.assertGreaterEqual(wav.getnframes() - item['last_phoneme_end_sample'], 16000)
                    if item['scenario'] == 'pause':
                        self.assertEqual(item['pause_end_sample'] - item['pause_start_sample'], item['internal_pause_ms'] * 16)
                        wav.setpos(item['pause_start_sample'])
                        self.assertEqual(set(wav.readframes(item['pause_end_sample'] - item['pause_start_sample'])), {0})
                    if item['scenario'] == 'overlap':
                        self.assertGreaterEqual(item['assistant_start_sample'], 16000)
                        self.assertLess(item['assistant_start_sample'], item['speech_start_sample'])
                        self.assertGreater(item['assistant_end_sample'], item['speech_start_sample'])
                        self.assertGreaterEqual(wav.getnframes() - item['assistant_end_sample'], 16000)
                        for key in ('human_reference_file', 'assistant_reference_file'):
                            with wave.open(str(out / item[key])) as ref:
                                self.assertEqual(ref.getnframes(), wav.getnframes())
            with wave.open(str(out / 'controle-lisa-seule.wav')) as wav:
                self.assertEqual(wav.getframerate(), 16000)
                self.assertEqual(set(wav.readframes(16000)), {0})


if __name__ == '__main__':
    unittest.main()
