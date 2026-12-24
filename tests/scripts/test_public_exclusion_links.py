"""Regression tests for public exclusion policy and exported documentation links."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

EXPORT = load('public_export', 'scripts/export-public-tree.py')
LINKS = load('public_links', 'scripts/check-public-links.py')


class PublicExclusionTests(unittest.TestCase):
    def test_october_policy_applies_even_to_former_includes(self):
        policy = json.loads((ROOT / 'scripts/public-tree-exclusions.json').read_text())
        for path in ['docs/plans/a.md', 'docs/research/a.md', 'docs/marketing/a.md',
                     'docs/chaine-controle.md', 'scripts/recette-comparatif/a.py',
                     'scripts/qa/a.py', 'vscode-extension/out/a.js', 'data/cache.db-wal',
                     'docs/qa/code-buddy-studio/cowork-demo-moneyshot.gif']:
            with self.subTest(path=path):
                self.assertTrue(EXPORT.excluded(path, policy['exclude'], policy['include']))

    def test_post_export_check_scans_nested_docs_and_reference_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'docs' / 'sub').mkdir(parents=True)
            (root / 'docs' / 'sub' / 'page.md').write_text(
                '[inline](../qa/demo.gif)\n[reference][demo]\n\n[demo]: ../research/notes.md\n'
                '```md\n[example](../qa/ignored.md)\n```\n')
            (root / 'docs' / 'sub' / 'page.html').write_text('<img src="../qa/demo.gif">')
            (root / 'cowork').mkdir()
            (root / 'cowork' / 'README.md').write_text('[demo](../docs/qa/demo.gif)')
            result = LINKS.check_excluded_links(root, ['docs/qa/', 'docs/research/'])
            self.assertEqual(len(result['failures']), 4)
            self.assertEqual({f['file'] for f in result['failures']},
                             {'docs/sub/page.md', 'docs/sub/page.html', 'cowork/README.md'})

    def test_reports_a_kept_test_whose_script_is_left_out(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'tests' / 'scripts').mkdir(parents=True)
            (root / 'tests' / 'scripts' / 'a.test.ts').write_text(
                "import { a } from '../../scripts/qa/a.mjs';\nimport { b } from '../../scripts/b.mjs';\n")
            (root / 'tests' / 'scripts' / 'c.test.ts').write_text("const c = await import('../../scripts/qa/c.mjs');\n")
            self.assertEqual(EXPORT.orphan_tests(root, ['scripts/qa/']), [
                {'test': 'tests/scripts/a.test.ts', 'missing': 'scripts/qa/a.mjs'},
                {'test': 'tests/scripts/c.test.ts', 'missing': 'scripts/qa/c.mjs'}])


if __name__ == '__main__':
    unittest.main()
