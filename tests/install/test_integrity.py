import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

INSTALLER = Path(os.environ.get('INSTALL_TEST_SCRIPT', Path(__file__).resolve().parents[2] / 'install.sh'))
QA = Path(os.environ['INSTALL_TEST_TMP'])


class InstallerIntegrityTest(unittest.TestCase):
    def run_installer(self, manifest, hash_fails=False):
        with tempfile.TemporaryDirectory(dir=QA) as tmp:
            root = Path(tmp)
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            def executable(name, body):
                path = bin_dir / name
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o755)
            executable('curl', '''
case "$*" in
  *SHASUMS256.txt*)
    case "$TEST_MANIFEST" in
      unavailable) exit 22 ;;
      missing) printf '%s\\n' 'abc unrelated.tar.gz' ;;
      mismatch) printf '%s  %s\\n' 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' 'node-v20.18.1-linux-x64.tar.gz' ;;
      valid) printf '%s  %s\\n' "$TEST_HASH" 'node-v20.18.1-linux-x64.tar.gz' ;;
    esac ;;
  *) while [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; printf archive > "$1"; exit 0; fi; shift; done ;;
esac''')
            executable('uname', 'case "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac')
            executable('tar', 'echo EXTRACTION_ATTEMPTED; exit 1')
            if hash_fails:
                executable('sha256sum', 'exit 1')
            env = os.environ.copy()
            env.update(HOME=str(root), TMPDIR=str(root), PATH=str(bin_dir) + ':/usr/bin:/bin',
                       CODEBUDDY_HOME=str(root / '.codebuddy'),
                       CODEBUDDY_NODE_VERSION='20.18.1',
                       CODEBUDDY_NODE_DIST='https://nodejs.org/dist',
                       CODEBUDDY_MIN_NODE_MAJOR='999', TEST_MANIFEST=manifest,
                       TEST_HASH=hashlib.sha256(b'archive').hexdigest())
            return subprocess.run(['sh', str(INSTALLER)], env=env, text=True, capture_output=True)

    def test_unavailable_manifest_stops_before_extraction(self):
        result = self.run_installer('unavailable')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('SHASUMS256.txt', result.stderr)
        self.assertNotIn('EXTRACTION_ATTEMPTED', result.stdout)

    def test_missing_entry_stops_before_extraction(self):
        result = self.run_installer('missing')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('SHASUMS256.txt', result.stderr)
        self.assertNotIn('EXTRACTION_ATTEMPTED', result.stdout)

    def test_mismatched_checksum_stops_before_extraction(self):
        result = self.run_installer('mismatch')
        self.assertIn('checksum mismatch', result.stderr)
        self.assertNotIn('EXTRACTION_ATTEMPTED', result.stdout)

    def test_valid_checksum_reaches_extraction(self):
        result = self.run_installer('valid')
        self.assertIn('Checksum verified', result.stdout)
        self.assertIn('EXTRACTION_ATTEMPTED', result.stdout)

    def test_failed_hash_stops_before_extraction(self):
        result = self.run_installer('valid', hash_fails=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('sha256', result.stderr.lower())
        self.assertNotIn('EXTRACTION_ATTEMPTED', result.stdout)


if __name__ == '__main__':
    unittest.main()
