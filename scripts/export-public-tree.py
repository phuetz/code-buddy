#!/usr/bin/env python3
"""Export tracked source to a NEW directory, then scan it. No Git rewrite, commit or network.

Requires Python/Pillow/ffprobe/Tesseract (eng+fra) and gitleaks on PATH.
The existing gitleaks fixture fingerprints remain active; reports contain redacted values only.
"""
import argparse
import fnmatch
import hashlib
import importlib.util
import io
import json
import posixpath
import re
from pathlib import Path, PurePosixPath
import subprocess
import tarfile


def excluded(name, patterns, include=()):
    if name in include:
        return False
    return any(name == p.rstrip('/') or name.startswith(p.rstrip('/') + '/')
               or fnmatch.fnmatchcase(name, p.rstrip('/') if p.endswith('/') else p)
               or (p.endswith('/') and fnmatch.fnmatchcase(name, p + '*')) for p in patterns)


def export(root, revision, destination, patterns, include=()):
    if destination.exists():
        raise ValueError('destination already exists; refusing to overwrite')
    if destination == root or root.is_relative_to(destination):
        raise ValueError('destination must not contain the source repository')
    commit = subprocess.check_output(['git', 'rev-parse', '--verify', revision + '^{commit}'], cwd=root, text=True).strip()
    archive = subprocess.check_output(['git', 'archive', '--format=tar', commit], cwd=root)
    destination.mkdir(parents=True, mode=0o700)
    files, omitted = [], []
    digest = hashlib.sha256()
    with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
        for member in tree:
            name = member.name
            if excluded(name, patterns, include):
                if not member.isdir():
                    omitted.append(name)
                continue
            rel = PurePosixPath(name)
            if rel.is_absolute() or '..' in rel.parts:
                raise ValueError('unsafe archive path')
            if member.isdir():
                continue
            # No link is followed or created, even when its destination is internal.
            if not member.isfile():
                raise ValueError('non-regular archive entry: ' + name)
            data = tree.extractfile(member).read()
            target = destination.joinpath(*rel.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            mode = 0o755 if member.mode & 0o111 else 0o644
            target.chmod(mode)
            digest.update(name.encode() + b'\0' + str(mode).encode() + b'\0' + hashlib.sha256(data).digest())
            files.append(name)
    return {'revision': commit, 'files': len(files), 'excluded_files': len(omitted),
            'manifest_sha256': digest.hexdigest(), 'excluded': omitted}


def orphan_tests(out, patterns, include=()):
    """Exported tests that import a file left out of the export: they can only fail."""
    found = []
    for test in sorted(out.rglob('*.test.ts*')):
        name = test.relative_to(out).as_posix()
        for target in re.findall(r"""(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]""", test.read_text(encoding='utf-8')):
            path = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
            if excluded(path, patterns, include):
                found.append({'test': name, 'missing': path})
    return found


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--revision', default='HEAD')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--report', type=Path, required=True, help='New report file outside the exported tree')
    args = parser.parse_args()
    root, out, report = args.root.resolve(), args.out.resolve(), args.report.resolve()
    if report == out or report.is_relative_to(out) or report.exists():
        parser.error('report must be a new file outside the export')
    policy = json.loads((root / 'scripts/public-tree-exclusions.json').read_text())
    result = export(root, args.revision, out, policy['exclude'], policy.get('include', []))
    # Validate the actual exported documentation using the source policy.
    spec = importlib.util.spec_from_file_location('public_links', root / 'scripts/check-public-links.py')
    link_checker = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(link_checker)
    result['excluded_links'] = link_checker.check_excluded_links(
        out, policy['exclude'], policy.get('include', []))
    result['orphan_tests'] = orphan_tests(out, policy['exclude'], policy.get('include', []))
    # The source scanner is used deliberately: the scan includes ALL exported files.
    spec = importlib.util.spec_from_file_location('personal_scan', root / 'scripts/scan-personal-data.py')
    scanner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scanner)
    result['personal_data'] = scanner.scan_directory(out, ocr=True)
    report.parent.mkdir(parents=True, exist_ok=True)
    leaks_report = report.with_suffix('.gitleaks.json')
    if leaks_report.exists():
        parser.error('gitleaks report already exists')
    run = subprocess.run(['gitleaks', 'dir', '--no-banner', '--redact=100', '--exit-code=1',
                          '--report-format=json', '--report-path=' + str(leaks_report), '.'],
                         cwd=out, capture_output=True, text=True)
    result['gitleaks_exit_code'] = run.returncode
    # Never forward scanner stderr: only bounded counts and fully redacted JSON.
    result['gitleaks_findings'] = len(json.loads(leaks_report.read_text())) if leaks_report.exists() else None
    result['passed'] = not result['excluded_links']['failures'] and not result['orphan_tests'] and not result['personal_data']['findings'] and not result['personal_data']['errors'] and run.returncode == 0
    report.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({key: result[key] for key in ['revision', 'files', 'excluded_files', 'manifest_sha256', 'gitleaks_exit_code', 'gitleaks_findings', 'passed']}))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
