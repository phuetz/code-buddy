"""Exercise the actual CLI help without a provider or user credentials."""
import os
import json
from fnmatch import fnmatchcase
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
SELF = Path(__file__).resolve()

SUPPORTED = ('--allowed-tools', '--disallowed-tools')
FORBIDDEN = ('--' + 'allowedTools', '--' + 'disallowedTools')


def tracked_files():
    result = subprocess.run(['git', 'ls-files', '-z'], cwd=ROOT,
                            capture_output=True, timeout=30)
    if result.returncode != 0:
        raise AssertionError(result.stderr.decode())
    return [name.decode() for name in result.stdout.split(b'\0') if name]


class ToolFlagsTest(unittest.TestCase):
    def test_full_help_advertises_only_supported_tool_flags(self):
        result = subprocess.run(['node', '--import', 'tsx', 'src/index.ts', '--help-all'],
                                cwd=ROOT, env=os.environ.copy(), capture_output=True,
                                text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        for flag in SUPPORTED:
            self.assertIn(flag, result.stdout)
        for flag in FORBIDDEN:
            self.assertFalse(flag in result.stdout, flag)

    def test_fleet_recipe_uses_supported_spelling(self):
        text = (ROOT / 'docs/fleet-guide.md').read_text(encoding='utf-8')
        for flag in FORBIDDEN:
            self.assertFalse(flag in text, flag)

    def test_cli_declares_the_advertised_tool_flags(self):
        text = (ROOT / 'src/index.ts').read_text(encoding='utf-8')
        for flag in SUPPORTED:
            self.assertIn(f'"{flag} <patterns>"', text)
        # The camelCase spelling must never be declared as a CLI option.
        self.assertNotIn('"--' + 'allowedTools', text)
        self.assertNotIn('"--' + 'disallowedTools', text)

    def test_all_tracked_files_use_supported_tool_flags(self):
        """No public instruction or runtime source may teach the refused spelling.

        Historical reports stay outside the public tree. Security test fixtures
        can quote hostile input; binary files (NUL byte) are skipped.
        """
        policy = json.loads((ROOT / 'scripts/public-tree-exclusions.json').read_text())
        files = [name for name in tracked_files() if not name.startswith('tests/')
                 and (name in policy.get('include', []) or not any(
                     name == pattern.rstrip('/') or name.startswith(pattern.rstrip('/') + '/')
                     or fnmatchcase(name, pattern) for pattern in policy['exclude']))]
        self.assertTrue(files, 'No tracked files were checked')
        self.assertIn('skills/code-buddy/SKILL.md', files)
        self.assertIn('.claude/skills/code-buddy/references/cli-reference.md', files)
        self.assertIn('src/daemon/agent-task-executor.ts', files)
        for name in files:
            if (ROOT / name).resolve() == SELF:
                continue
            with self.subTest(file=name):
                data = (ROOT / name).read_bytes()
                if b'\0' in data:
                    continue
                text = data.decode('utf-8', errors='replace')
                for flag in FORBIDDEN:
                    self.assertFalse(flag in text, f'{name} cites {flag}')


if __name__ == '__main__':
    unittest.main()
