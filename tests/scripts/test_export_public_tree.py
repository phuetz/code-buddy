"""Public export boundaries: no Git rewrite, no overwrite, no symlink traversal."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('public_export', Path(__file__).resolve().parents[2] / 'scripts/export-public-tree.py')
EXPORT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EXPORT)


class ExportTests(unittest.TestCase):
    def test_reachy_pointer_checkout_uses_no_external_filter(self):
        root = Path(__file__).resolve().parents[2]
        vendor = Path('vendor/reachy-conversation')
        pointer = vendor / 'docs/assets/conversation_app_arch.svg'
        with tempfile.TemporaryDirectory() as temporary:
            work = Path(temporary)
            for name in [Path('.gitattributes'), vendor / '.gitattributes', pointer]:
                (work / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / name, work / name)
            subprocess.run(['git', 'init', '-q'], cwd=work, check=True)
            def git(*args):
                return subprocess.check_output(['git', '-c', 'filter.lfs.required=true',
                                                '-c', 'filter.lfs.process=false', *args], cwd=work)
            attrs = git('check-attr', '-z', 'filter', 'text', '--', str(pointer)).split(b'\0')
            self.assertEqual(attrs[1:3], [b'filter', b'unspecified'])
            self.assertEqual(attrs[4:6], [b'text', b'unset'])
            git('add', '--', str(pointer))
            (work / pointer).unlink()
            git('checkout-index', '--', str(pointer))
            self.assertEqual((work / pointer).read_bytes(), (root / pointer).read_bytes())

    def test_exclusions_cover_subtrees_and_globs(self):
        for path in ['docs/reports/a.md', 'docs/reports/nested/b.md', '_qa/proof.json', 'BANC-RAW.json']:
            self.assertTrue(EXPORT.excluded(path, ['docs/reports/', '_qa/', 'BANC-*.json']))
        self.assertFalse(EXPORT.excluded('src/_qa.ts', ['_qa/']))

    def test_public_policy_keeps_the_cli_skill_required_by_the_build(self):
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / 'scripts/public-tree-exclusions.json').read_text())
        for name in ['SKILL.md', 'references/cli-reference.md', 'scripts/buddy-local.sh']:
            self.assertFalse(EXPORT.excluded('.claude/skills/code-buddy/' + name, policy['exclude'], policy['include']))
        self.assertTrue(EXPORT.excluded('.claude/settings.local.json', policy['exclude'], policy['include']))

    def test_public_policy_excludes_internal_work_and_sensitive_capture_pixels(self):
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / 'scripts/public-tree-exclusions.json').read_text())
        for name in ['docs/studies/example.md', 'docs/operations/state.md',
                     'docs/briefs/example.md', 'scripts/influencer/example.py',
                     'apps/codebuddy-real-campaign/example.md',
                     'apps/example/.codebuddy/tool-results/call.txt',
                     'docs/screenshots/cowork-react-error-185.png',
                     'docs/screenshots/cowork-update-depth.png']:
            self.assertTrue(EXPORT.excluded(name, policy['exclude'], policy['include']), name)
        self.assertFalse(EXPORT.excluded('src/security/project-trust.ts', policy['exclude'], policy['include']))

    def test_export_omits_campaign_sources_and_tests_of_private_harnesses(self):
        root = Path(__file__).resolve().parents[2]
        policy = json.loads((root / 'scripts/public-tree-exclusions.json').read_text())
        for name in ['docs/mysoulmate-production-cahier-des-charges.md',
                     'scripts/mysoulmate/render-fixture.py',
                     'scripts/gpuNode/workflows/krea2-persona-edit.json',
                     'scripts/run-fixture-editorial.sh', 'scripts/codebuddy-real-app-campaign.mjs',
                     'tests/qa/test_first_hour_data_oracle.py', 'tests/scripts/package-install-smoke.test.ts',
                     'tests/scripts/influencer/test_production_pipeline.py',
                     'tests/alexa-terminal/test_terminal.py', 'livrables/example.py']:
            with self.subTest(name=name):
                self.assertTrue(EXPORT.excluded(name, policy['exclude'], policy['include']), name)
        for name in ['scripts/deleguer.sh', 'tests/scripts/deleguer-self-copy.sh',
                     'docs/qa/code-buddy-studio/screenshots/01-home-work-surface.jpg']:
            self.assertFalse(EXPORT.excluded(name, policy['exclude'], policy['include']), name)

    def test_export_is_tracked_only_and_refuses_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'
            root.mkdir()
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=root, stderr=subprocess.DEVNULL)
            git('init', '-q')
            (root / 'keep.md').write_text('public')
            (root / 'private.md').write_text('private fixture')
            git('add', 'keep.md', 'private.md')
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture')
            before = git('rev-parse', 'HEAD')
            (root / 'untracked.md').write_text('not exported')
            out = Path(tmp) / 'out'
            result = EXPORT.export(root, 'HEAD', out, ['private.md'])
            self.assertEqual(result['files'], 1)
            self.assertEqual((out / 'keep.md').read_text(), 'public')
            self.assertFalse((out / '.git').exists())
            self.assertFalse((out / 'untracked.md').exists())
            self.assertEqual(before, git('rev-parse', 'HEAD'))
            with self.assertRaises(ValueError):
                EXPORT.export(root, 'HEAD', out, [])
