"""Les gardes d'une archive sans Git contrôlent l'export, jamais son parent."""
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]


class ExportGuardTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='validate-export-')
        self.parent = Path(self.temporary.name)
        self.root = self.parent / 'export'
        (self.root / 'scripts/ci').mkdir(parents=True)
        for name in ['scan-personal-data.py', 'ci/gitleaks.sh']:
            shutil.copyfile(ROOT / 'scripts' / name, self.root / 'scripts' / name)
        # Le parent est un dépôt valide dont HEAD est contaminé : hériter de
        # ce dépôt au lieu de contrôler l'export doit faire échouer la preuve.
        self.private_path = '/home/' + 'pat' + 'rice' + '/fixture'
        (self.parent / 'parent.txt').write_text(self.private_path)
        self.git('init', '-q')
        self.git('add', 'parent.txt')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                 '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')

    def tearDown(self):
        self.temporary.cleanup()

    def git(self, *args):
        subprocess.run(['git', *args], cwd=self.parent, check=True, capture_output=True)

    def personal(self, *args):
        return subprocess.run(['python3', str(self.root / 'scripts/scan-personal-data.py'),
                               '--root', str(self.root), *args], capture_output=True, text=True)

    def test_clean_export_does_not_inherit_parent_head(self):
        result = self.personal()
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertIsNone(report['commit'])
        self.assertEqual(report['files'], 2)

    def test_dirty_export_is_rejected_without_printing_values(self):
        (self.root / 'fixture.txt').write_text(self.private_path)
        result = self.personal()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)['findings'],
                         [{'file': 'fixture.txt', 'rules': ['chemin-prive']}])
        self.assertNotIn(self.private_path, result.stdout)

    def test_broken_git_metadata_never_downgrades_to_directory_mode(self):
        (self.root / '.git').write_text('gitdir: missing\n')
        result = self.personal()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, '')

    def test_revision_is_not_silently_ignored_without_git(self):
        self.assertNotEqual(self.personal('--revision', 'HEAD').returncode, 0)

    def test_directory_links_are_not_followed(self):
        (self.root / 'dependency').symlink_to('..', target_is_directory=True)
        report = json.loads(self.personal().stdout)
        self.assertEqual(report['symlinks'], 1)
        self.assertEqual(report['findings'], [])

    def test_generated_files_are_still_scanned(self):
        (self.root / 'dist').mkdir()
        (self.root / 'dist/generated.js').write_text(self.private_path)
        report = json.loads(self.personal().stdout)
        self.assertEqual(report['findings'][0]['file'], 'dist/generated.js')

    @unittest.skipUnless(platform.system() == 'Linux' and platform.machine() == 'x86_64',
                         'Linux gitleaks integration')
    def test_compiled_redaction_patterns_are_not_private_keys(self):
        compiled = self.root / 'compiled'
        compiled.mkdir()
        source = ROOT / 'dist/security/data-redaction.js'
        self.assertTrue(source.is_file(), 'Run npm run build before the compiled-artifact test')
        shutil.copyfile(source, compiled / source.name)
        result = subprocess.run(['gitleaks', 'detect', '--no-git', '--source', '.',
                                 '--redact=100', '--no-banner'], cwd=compiled,
                                capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)

    @unittest.skipUnless(platform.system() == 'Linux' and platform.machine() == 'x86_64',
                         'pinned Linux launcher')
    def test_gitleaks_clean_then_dirty_export(self):
        def scan():
            return subprocess.run(['bash', 'scripts/ci/gitleaks.sh'], cwd=self.root,
                                  capture_output=True, text=True, timeout=60,
                                  env={**os.environ, 'GIT_CEILING_DIRECTORIES': str(self.parent)})
        clean = scan()
        self.assertEqual(clean.returncode, 0, clean.stderr)
        # Témoin synthétique construit à l'exécution, sans identifiant réel.
        import secrets
        token = 'ghp' + '_' + secrets.token_hex(18)
        (self.root / 'fixture.txt').write_text('token=' + token)
        dirty = scan()
        self.assertEqual(dirty.returncode, 1, dirty.stderr)
        self.assertIn('leaks found', dirty.stderr)
        self.assertNotIn(token, dirty.stdout + dirty.stderr)

    @unittest.skipUnless(platform.system() == 'Linux' and platform.machine() == 'x86_64',
                         'pinned Linux launcher')
    def test_gitleaks_preserves_worktree_and_index_checks(self):
        import secrets
        token = 'ghp' + '_' + secrets.token_hex(18)
        def git(*args):
            subprocess.run(['git', *args], cwd=self.root, capture_output=True, check=True)
        def scan():
            return subprocess.run(['bash', 'scripts/ci/gitleaks.sh'], cwd=self.root,
                                  capture_output=True, text=True, timeout=60).returncode
        git('init', '-q')
        tracked = self.root / 'tracked.txt'
        tracked.write_text('clean')
        git('add', 'tracked.txt')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
            '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
        self.assertEqual(scan(), 0)
        untracked = self.root / 'new.txt'
        untracked.write_text('token=' + token)
        self.assertEqual(scan(), 1)
        untracked.unlink()
        tracked.write_text('token=' + token)
        self.assertEqual(scan(), 1)
        git('add', 'tracked.txt')
        tracked.write_text('clean')
        self.assertEqual(scan(), 1)
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
            '-c', 'commit.gpgsign=false', 'commit', '-qm', 'synthetic HEAD fixture')
        git('add', 'tracked.txt')
        self.assertEqual(scan(), 1)


if __name__ == '__main__':
    unittest.main()
