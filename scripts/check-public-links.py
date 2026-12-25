#!/usr/bin/env python3
"""Check local file targets and GitHub-style heading anchors in the public documentation. No network."""
import argparse
import fnmatch
import html
import json
from pathlib import Path
import re
import unicodedata
from urllib.parse import unquote, urlsplit


def anchors(text):
    found = set(re.findall(r'\b(?:id|name)=[\"\']([^\"\']+)[\"\']', text))
    counts = {}
    text = re.sub(r'^\s*(```|~~~).*?^\s*\1\s*$', '', text, flags=re.M | re.S)
    for title in re.findall(r'^ {0,3}#{1,6}\s+(.+?)\s*#*$', text, flags=re.M):
        title = re.sub(r'\[([^\]]+)\]\([^)]*\)', r'\1', title)
        title = re.sub(r'<[^>]+>', '', html.unescape(title)).lower()
        slug = ''.join(c for c in title if c in '-_ ' or unicodedata.category(c)[0] in 'LN').replace(' ', '-')
        count = counts.get(slug, 0)
        found.add(slug if count == 0 else f'{slug}-{count}')
        counts[slug] = count + 1
    return found


def check(root, excluded=(), include=()):
    def omitted(path):
        name = path.relative_to(root).as_posix()
        if name in include:
            return False
        return any(name == p.rstrip('/') or name.startswith(p.rstrip('/') + '/')
                   or fnmatch.fnmatchcase(name, p.rstrip('/') if p.endswith('/') else p)
                   or (p.endswith('/') and fnmatch.fnmatchcase(name, p + '*')) for p in excluded)
    sources = [root / n for n in ['README.md', 'README.fr.md', 'index.html']]
    sources += sorted((root / 'docs').glob('*.md'))
    failures, checked = [], 0
    cache = {}
    for source in sources:
        if not source.exists() or omitted(source):
            continue
        text = source.read_text()
        text = re.sub(r'^\s*(```|~~~).*?^\s*\1\s*$', '', text, flags=re.M | re.S)
        text = re.sub(r'`[^`\n]+`', '', text)
        links = re.findall(r'!?\[[^\]\n]*\]\(([^\s)]+)(?:\s+[\"\'][^)]*)?\)', text)
        links += re.findall(r'\b(?:href|src)=[\"\']([^\"\']+)[\"\']', text)
        for raw in links:
            target = html.unescape(raw).strip('<>')
            prefix = 'https://github.com/phuetz/code-buddy/blob/main/'
            if target.startswith(prefix):
                target = '/' + target[len(prefix):]
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not target or target.startswith(('mailto:', 'data:')):
                continue
            path = unquote(parsed.path)
            resolved = (root / path.lstrip('/') if path.startswith('/') else source.parent / path).resolve() if path else source
            checked += 1
            if not resolved.is_relative_to(root) or not resolved.exists() or omitted(resolved):
                failures.append({'file': source.relative_to(root).as_posix(), 'target': target, 'reason': 'missing file'})
            elif parsed.fragment and resolved.suffix in ['.md', '.html']:
                if resolved not in cache:
                    cache[resolved] = anchors(resolved.read_text())
                if unquote(parsed.fragment) not in cache[resolved]:
                    failures.append({'file': source.relative_to(root).as_posix(), 'target': target, 'reason': 'missing anchor'})
    return {'sources': len(sources), 'checked': checked, 'failures': failures}


def check_excluded_links(root, excluded=(), include=()):
    """Check retained Markdown/HTML sources against exclusions, including absent targets."""
    root = root.resolve()
    def omitted(path):
        name = path.relative_to(root).as_posix()
        if name in include:
            return False
        return any(name == p.rstrip('/') or name.startswith(p.rstrip('/') + '/')
                   or fnmatch.fnmatchcase(name, p.rstrip('/') if p.endswith('/') else p)
                   or (p.endswith('/') and fnmatch.fnmatchcase(name, p + '*')) for p in excluded)

    sources = sorted(p for p in root.rglob('*')
                     if p.is_file() and p.suffix.lower() in ('.md', '.html'))
    failures, checked = [], 0
    for source in sources:
        if omitted(source):
            continue
        text = source.read_text(encoding='utf-8')
        text = re.sub(r'^\s*(```|~~~).*?^\s*\1\s*$', '', text, flags=re.M | re.S)
        text = re.sub(r'`[^`\n]+`', '', text)
        links = re.findall(r'!?\[[^\]\n]*\]\(<?([^\s)>]+)>?(?:\s+[\"\'][^)]*)?\)', text)
        links += re.findall(r'^ {0,3}\[[^\]\n]+\]:\s*<?([^\s>]+)>?', text, flags=re.M)
        links += re.findall(r'\b(?:href|src)=[\"\']([^\"\']+)[\"\']', text, flags=re.I)
        for raw in links:
            target = html.unescape(raw)
            prefix = 'https://github.com/phuetz/code-buddy/blob/main/'
            if target.startswith(prefix):
                target = '/' + target[len(prefix):]
            parsed = urlsplit(target)
            if parsed.scheme or parsed.netloc or not parsed.path:
                continue
            path = unquote(parsed.path)
            resolved = (root / path.lstrip('/') if path.startswith('/') else source.parent / path).resolve()
            if not resolved.is_relative_to(root):
                continue
            checked += 1
            if omitted(resolved):
                failures.append({'file': source.relative_to(root).as_posix(), 'target': raw,
                                 'reason': 'excluded target'})
    return {'sources': len(sources), 'checked': checked, 'failures': failures}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--excluded-only', action='store_true', help='Check excluded targets recursively in exported docs')
    parser.add_argument('--public-policy', action='store_true', help='Check source links as if publication exclusions were applied')
    args = parser.parse_args()
    root = args.root.resolve()
    policy = json.loads((root / 'scripts/public-tree-exclusions.json').read_text()) if args.public_policy else {}
    result = (check_excluded_links if args.excluded_only else check)(
        root, policy.get('exclude', []), policy.get('include', []))
    print(json.dumps(result, indent=2, ensure_ascii=False))
    raise SystemExit(bool(result['failures']))
