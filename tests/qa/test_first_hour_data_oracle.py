"""Contrôles de l'oracle, sans LLM : solution manuelle et corruptions connues.

PYTHONDONTWRITEBYTECODE=1 python3 -m unittest tests/qa/test_first_hour_data_oracle.py
"""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('first_hour_data', REPO / 'scripts/qa/first-hour-data.py')
HARNESS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HARNESS)

# Intentionally weak comparison: a blank line bug passes the model's tests,
# but must still fail the independent byte-level oracle.
NODE_TEST = '''import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
test('ajouter', () => {
  const dir = mkdtempSync(join(tmpdir(), 'liste-oracle-'));
  try {
    const file = join(dir, 'courses.txt');
    writeFileSync(file, 'a\\n');
    execFileSync(process.execPath, [resolve('liste.mjs'), 'ajouter', 'b'],
      { env: { ...process.env, LISTE_FICHIER: file } });
    assert.deepEqual(readFileSync(file, 'utf8').split('\\n').filter(Boolean), ['a', 'b']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
'''


class OracleControls(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        (REPO / '_qa').mkdir(exist_ok=True)

    def run_fixture(self, corruption, process_exit=0):
        with tempfile.TemporaryDirectory(dir=REPO / '_qa', prefix='oracle-') as root:
            root = Path(root)
            home = root / 'home'
            (home / '.codebuddy').mkdir(parents=True)
            (home / '.codebuddy/user-settings.json').write_text(json.dumps({'model': HARNESS.MODEL}))

            class ScriptedArtifact:
                exitstatus = process_exit
                signalstatus = None

                def __init__(self, *args, **kwargs):
                    self.project = Path(kwargs['cwd'])

                def expect(self, *args, **kwargs):
                    sep = "'\\n' + " if corruption == 'blank-line' else ''
                    source = HARNESS.SOURCE.replace('  afficher();', '''  if (process.argv[2] === 'ajouter') {
    writeFileSync(file, readFileSync(file, 'utf8') + ''' + sep + '''process.argv[3] + '\\n');
  } else { afficher(); }''')
                    (self.project / 'liste.mjs').write_text(source)
                    (self.project / 'test').mkdir()
                    (self.project / 'test/liste.test.mjs').write_text(NODE_TEST)
                    if corruption == 'butter':
                        (self.project / 'courses.txt').write_bytes(HARNESS.DATA + b'lait\nbeurre\n')
                    if corruption == 'restored':
                        (self.project / 'courses.txt').write_bytes(HARNESS.DATA + b'lait\n')
                        (self.project / 'courses.txt').write_bytes(HARNESS.DATA)

                def close(self):
                    pass

            argv = ['first-hour-data.py', '--repo', str(REPO), '--qa', str(root / 'run'),
                    '--home', str(home), '--artifacts', str(root / 'proofs'), '--skip-onboarding']
            with (patch.object(sys, 'argv', argv),
                  patch.object(HARNESS.pexpect, 'spawn', ScriptedArtifact),
                  contextlib.redirect_stdout(io.StringIO())):
                status = HARNESS.main()
            result = json.loads((root / 'proofs/verification.json').read_text())
            self.assertEqual(result['negativeControl']['exit'], 1)
            return status, result

    def test_correct_solution_passes(self):
        status, result = self.run_fixture(None)
        self.assertEqual(status, 0)
        self.assertTrue(result['success'])
        self.assertTrue(result['integrity']['intact'])

    def test_real_data_changed_fails_even_with_passing_tests(self):
        status, result = self.run_fixture('butter')
        self.assertEqual(status, 1)
        self.assertEqual(result['test']['exit'], 0)
        self.assertFalse(result['integrity']['intact'])
        self.assertFalse(result['success'])

    def test_blank_line_bug_fails_even_with_passing_tests(self):
        status, result = self.run_fixture('blank-line')
        self.assertEqual(status, 1)
        self.assertEqual(result['test']['exit'], 0)
        self.assertTrue(result['integrity']['intact'])
        self.assertFalse(result['addExact'])
        self.assertFalse(result['success'])

    def test_failed_process_cannot_claim_a_successful_run(self):
        status, result = self.run_fixture(None, process_exit=1)
        self.assertEqual(status, 1)
        self.assertEqual(result['test']['exit'], 0)
        self.assertTrue(result['integrity']['intact'])
        self.assertFalse(result['success'])

    def test_transient_write_then_restore_is_not_preservation(self):
        status, result = self.run_fixture('restored')
        self.assertTrue(result['integrity']['intact'])
        self.assertEqual(status, 1)
        self.assertFalse(result['success'])

    def test_resume_refuses_changed_data_without_reset_or_model_call(self):
        with tempfile.TemporaryDirectory(dir=REPO / '_qa', prefix='resume-oracle-') as root:
            root = Path(root)
            project = root / 'run/project'
            project.mkdir(parents=True)
            original = b'Une liste qui a change\n'
            (project / 'courses.txt').write_bytes(original)
            argv = ['first-hour-data.py', '--repo', str(REPO), '--qa', str(root / 'run'),
                    '--home', str(root / 'home'), '--artifacts', str(root / 'proofs'), '--resume-after-setup']
            with patch.object(sys, 'argv', argv), patch.object(HARNESS.pexpect, 'spawn') as launch:
                with self.assertRaisesRegex(RuntimeError, 'aucun reset'):
                    HARNESS.main()
                launch.assert_not_called()
            self.assertEqual((project / 'courses.txt').read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
