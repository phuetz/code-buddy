"""Régressions du balayage indépendant, sans identifiant littéral dans le dépôt."""
import importlib.util
import io
from pathlib import Path
import unittest
from PIL import Image, PngImagePlugin

SPEC = importlib.util.spec_from_file_location(
    'personal_scan', Path(__file__).resolve().parents[2] / 'scripts/scan-personal-data.py')
SCAN = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SCAN)


class PersonalDataScanTests(unittest.TestCase):
    def test_private_email_matches_its_normalized_digest(self):
        import hashlib
        from unittest.mock import patch
        digest = hashlib.sha256(b'contact.prive@example.test').hexdigest()
        with patch.object(SCAN, 'PRIVATE_EMAIL_DIGESTS', {digest}):
            payload = b'[contact](mailto:Contact.Prive%40Example.Test)'
            self.assertIn('courriel', SCAN.detect('note.md', payload))
            self.assertNotIn('courriel', SCAN.detect('note.md', b'public@example.test'))

    def test_binary_nul_and_utf16_past_prefix(self):
        path = '/home/' + 'pat' + 'rice' + '/cache'
        for encoding in ['utf-8', 'utf-16le', 'utf-16be']:
            for offset in [0, 1]:
                payload = b'\0\xff' + b' ' * (9000 + offset) + path.encode(encoding)
                self.assertIn('chemin-prive', SCAN.detect('native.exe', payload))

    def test_compressed_png_metadata_is_inspected(self):
        path = '/home/' + 'pat' + 'rice' + '/cache'
        info = PngImagePlugin.PngInfo()
        info.add_itxt('Comment', path, zip=True)
        output = io.BytesIO()
        Image.new('RGB', (1, 1)).save(output, format='PNG', pnginfo=info)
        data = output.getvalue()
        self.assertNotIn(path.encode(), data)
        text, gps = SCAN.image_metadata(data)
        self.assertFalse(gps)
        self.assertIn('chemin-prive', SCAN.detect('image.png', data, text))

    def test_audio_metadata_uses_requested_blob_and_removes_temporary_file(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        observed = []

        def probe(command, **kwargs):
            path = Path(command[-1])
            observed.append(path)
            self.assertEqual(path.read_bytes(), b'archived audio')
            return SimpleNamespace(stdout=b'{"tags": {}}')

        with patch.object(SCAN.subprocess, 'run', side_effect=probe):
            self.assertEqual(
                SCAN.metadata('missing.wav', b'archived audio', Path('/nonexistent')),
                ('{"tags": {}}', 'audio-video', False),
            )
        self.assertFalse(observed[0].exists())

    def test_audio_metadata_cleans_up_after_probe_failure(self):
        from unittest.mock import patch
        observed = []

        def probe(command, **kwargs):
            observed.append(Path(command[-1]))
            raise RuntimeError('probe failure')

        with patch.object(SCAN.subprocess, 'run', side_effect=probe):
            with self.assertRaisesRegex(RuntimeError, 'probe failure'):
                SCAN.metadata('missing.wav', b'archived audio', Path('/nonexistent'))
        self.assertFalse(observed[0].exists())

    def test_invalid_media_fails_instead_of_certifying_zero(self):
        with self.assertRaises(Exception):
            SCAN.image_metadata(b'not-an-image')

    def test_ocr_reads_pixels_offline_and_does_not_report_the_text(self):
        from PIL import ImageDraw, ImageFont
        image = Image.new('RGB', (800, 100), 'white')
        font = ImageFont.truetype('DejaVuSans.ttf', 32)
        value = '/home/' + 'pat' + 'rice' + '/project'
        ImageDraw.Draw(image).text((20, 20), value, font=font, fill='black')
        output = io.BytesIO()
        image.save(output, format='PNG')
        text = SCAN.image_ocr(output.getvalue())
        self.assertIn('chemin-prive', SCAN.ocr_rules(text))
        self.assertIn('identite-image', SCAN.ocr_rules(text))
        self.assertNotIn(value, str(SCAN.ocr_rules(text)))

    def test_ocr_failure_is_not_a_clean_result(self):
        import subprocess
        from unittest.mock import patch
        output = io.BytesIO()
        Image.new('RGB', (10, 10)).save(output, format='PNG')
        with patch.object(SCAN.subprocess, 'run', side_effect=FileNotFoundError):
            with self.assertRaises(FileNotFoundError):
                SCAN.image_ocr(output.getvalue())



class RetiredSecretTests(unittest.TestCase):
    def test_retired_value_is_rejected_even_without_a_key_assignment(self):
        import hashlib
        from unittest.mock import patch
        value = 'qa-c05-retired-fixture-' + 'x' * 20
        digest = hashlib.sha256(value.encode()).hexdigest()
        with patch.object(SCAN, 'RETIRED_DIGESTS', {digest: len(value)}, create=True):
            self.assertIn('secret-retire', SCAN.detect('audit.md', ('Citation : ' + value).encode()))

    def test_preimage_shorter_than_32_is_ignored(self):
        import hashlib
        from unittest.mock import patch
        value = 'y' * 30
        digest = hashlib.sha256(value.encode()).hexdigest()
        with patch.object(SCAN, 'RETIRED_DIGESTS', {digest: len(value)}, create=True):
            self.assertNotIn('secret-retire', SCAN.detect('audit.md', value.encode()))
        self.assertGreaterEqual(SCAN.MIN_RETIRED_PREIMAGE, 32)
        self.assertTrue(all(length >= 32 for length in SCAN.RETIRED_DIGESTS.values()))

    def test_no_report_is_exempt_any_more(self):
        path = '/data/' + 'pat' + 'rice' + '/DEV/_qa'
        self.assertIn('chemin-prive', SCAN.detect('note.md', path.encode()))
        ancien = 'docs/reports/2026-10/RAPPORT-CTX1-allegement-claude-md.md'
        self.assertFalse(SCAN.historical_report(ancien))
        self.assertEqual(len(SCAN.HISTORICAL_PATH_REPORTS), 0)

    def test_private_persona_is_detected_as_a_whole_word(self):
        nom = 'Ja' + 'de'
        self.assertIn('persona-privee', SCAN.detect('note.md', f'chaîne de {nom} Rivière'.encode()))
        self.assertNotIn('persona-privee', SCAN.detect('note.md', ('ja' + 'deite').encode()))

    def test_full_mesh_address_is_detected(self):
        ip = '.'.join(['100', '73', '222', '64'])
        self.assertIn('reseau', SCAN.detect('note.md', f'http://{ip}:11434'.encode()))

    def test_short_author_paths_and_personal_domain_are_detected(self):
        short_linux = '/home/' + 'pat' + '/.config/app'
        short_win = 'C:\\Users\\' + 'Pat' + '\\book\\a.png'
        personal_domain = 'Pour `' + 'pat' + 'rice' + 'hu' + 'etz.fr`.'
        self.assertIn('chemin-prive', SCAN.detect('a.test.ts', short_linux.encode()))
        self.assertIn('chemin-prive', SCAN.detect('b.test.ts', short_win.encode()))
        self.assertIn('domaine-prive', SCAN.detect('plan.md', personal_domain.encode()))
        self.assertNotIn('chemin-prive', SCAN.detect('c.test.ts', b'/home/pattern/file'))


if __name__ == '__main__':
    unittest.main()
