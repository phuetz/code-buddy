"""Le préparateur fonctionne dans un dépôt déplacé, sans lire la vraie skill."""
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('alexa_preparer_tests', ROOT / 'scripts/alexa-preparer-tests.py')
PREPARER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREPARER)


class PreparerTests(unittest.TestCase):
    def run_preparer(self, explicit_source, external_patch=False):
        qa = ROOT / '_qa'
        qa.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='preparer-portable-', dir=qa) as temporary:
            parent = Path(temporary)
            repo = parent / 'repo-deplace'
            (repo / 'livrables').mkdir(parents=True)
            source = parent / ('source-choisie' if explicit_source else 'alexa-skills/LisaMaison')
            for relative in PREPARER.FILES:
                target = source / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('original\n')
            (source / 'lisa_config.py').write_text('temoin non copiable\n')
            artifact = parent / 'externe.patch' if external_patch else repo / 'livrables/lisamaison.patch'
            artifact.write_text(
                '--- a/lambda/lambda_function.py\n+++ b/lambda/lambda_function.py\n'
                '@@ -1 +1 @@\n-original\n+portable\n')
            destination = repo / '_qa/rejeu'
            arguments = ['alexa-preparer-tests.py', '--destination', str(destination)]
            if explicit_source:
                arguments += ['--source', str(source)]
            if external_patch:
                arguments += ['--patch', str(artifact)]
            copyfile = shutil.copyfile

            def copy_fixture(origin, target):
                self.assertTrue(origin.is_relative_to(source), f'source inattendue : {origin}')
                return copyfile(origin, target)

            with patch.object(PREPARER, 'ROOT', repo), patch.object(sys, 'argv', arguments), \
                    patch.object(PREPARER.shutil, 'copyfile', side_effect=copy_fixture):
                PREPARER.main()
            self.assertEqual((destination / 'lambda/lambda_function.py').read_text(), 'portable\n')
            self.assertEqual(sorted(p.relative_to(destination).as_posix()
                                    for p in destination.rglob('*') if p.is_file()), sorted(PREPARER.FILES))

    def test_default_source_follows_relocated_repository(self):
        self.run_preparer(explicit_source=False)

    def test_explicit_source_still_overrides_default(self):
        self.run_preparer(explicit_source=True)

    def test_public_export_accepts_an_external_patch(self):
        self.run_preparer(explicit_source=True, external_patch=True)

    @unittest.skipUnless(os.getenv('LISA_SKILL_ORIGINAL') and os.getenv('LISA_RECEIVER_ORIGINAL'),
                         'les originaux privés de la skill et du récepteur sont requis')
    def test_shipped_patches_apply_to_originals(self):
        skill = Path(os.environ['LISA_SKILL_ORIGINAL'])
        inputs = {'lisamaison': {name: skill / name for name in PREPARER.FILES},
                  'recepteur': {'recepteur.py': Path(os.environ['LISA_RECEIVER_ORIGINAL'])}}
        qa = ROOT / '_qa'
        qa.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=qa) as temporary:
            work = Path(temporary)
            for name, files in inputs.items():
                with self.subTest(name=name):
                    for relative, original in files.items():
                        target = work / relative
                        target.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(original, target)
                    artifact = ROOT / 'livrables' / (name + '.patch')
                    subprocess.run(['git', 'apply', '--check', str(artifact)], cwd=work, check=True,
                                   env={**os.environ, 'GIT_CEILING_DIRECTORIES': str(work.parent)})
                    subprocess.run(['patch', '--batch', '--forward', '-p1', '-i', str(artifact)], cwd=work, check=True)


if __name__ == '__main__':
    unittest.main()
