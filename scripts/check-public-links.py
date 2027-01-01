#!/usr/bin/env python3
"""Check local file targets and GitHub-style heading anchors in the public documentation. No network."""
import argparse
import fnmatch
import html
from itertools import chain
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


# Scan raw text, before Markdown parsing strips examples. Only report locations,
# never copy a suspect line into logs or into the public export report.
INTERNAL = {
    'local path': r'(?<![\w.])/(?:data\b|Users/|home/|tmp/[\w.-]+-[a-zA-Z0-9]{6}/)|\bDEV/|~/(?:[\w.-]+/?)',
    'local install': r'\.nvm/versions/node/v\d|<workspace>\w|\breview-before-|\bpropositions/',
    'host or service': r'Machine: Hub |Ryzen AI \d|GPU_NODE PC|\b[\w-]+-telegram` systemd|'
                       r'instance CUDA dédiée du harnais|sur cette machine partagée|[\w-]+-a2a\.service',
    'agent instructions': r'SPEC-CB\d|Tu travailles dans un worktree|Ne commite jamais|'
                          r'NE MODIFIE PAS CLAUDE|Notes for fleet Claudes|\d+ worktrees isolés',
    'internal workflow': r'Internal validation record|Validation interne|\bjournal/[\w-]+\.md|\b(?:AUDIT|VERIF|ETUDE)-[\w-]+\.md|\b[Ll]ots? [A-Z](?:-?\d+)?\b|CLOTURE|PRÊT/NON LIVRÉ|noms-publics\.json|lot témoin|Seul le pilote|'
                         r'La flotte doit vérifier|commande nocturne|D\d+ approuvée|Colab intact|'
                         r'fournie par le pilote|figurent dans le rapport|traces du partage|'
                         r'wiki d’intégrations antérieur|Branche : `fix/|\b[Cc]\d+-notes-candidat|candidat C\d+',
}
# Runtime files, standard tool homes, Docker user and generic examples are
# documented interfaces. They are not references to files in the distribution.
EXAMPLES = re.compile(
    r'~/(?:\.(?:codebuddy|openclaw|codex|ssh|local|config|claude|aws|hermes|screenpipe|pypirc|nv|npmrc|'
    r'npm-global|npm|nvm(?!/versions)|kube|jetbrains|gnupg|git-credentials|docker|cargo|azure)'
    r'|ComfyUI|ai-toolkit|mem0|project|dossier|sub|mon|Library|Documents|Videos|code-buddy)(?![\w-])'
    r'|/home/(?:youruser|codebuddy)/|~/DEV/(?:ai-toolkit|ComfyUI)\b'
    r'|\.codebuddy/(?:tool-results/|agent-memory/|knowledge-graph\.json|autonomy\.json)'
    r'|queue/(?:reply|sidebar)\b|\.codex/skills\b|\.git/…|`\.aws`|`\.claude/`'
    # Documented location for newly emitted proofs, never an existing artifact.
    r'|`docs/preuves/`')


def repository_path(target, root):
    """Map a GitHub link to this version's files (main or the current tag) to a local path."""
    package = root / 'package.json'
    version = json.loads(package.read_text(encoding='utf-8')).get('version', '') if package.exists() else ''
    for ref in ('main', f'v{version}'):
        prefix = f'https://github.com/phuetz/code-buddy/blob/{ref}/'
        if target.startswith(prefix):
            return '/' + target[len(prefix):]
    return target


def check_public_text(root, excluded, include):
    """Check all public guides, including nested pages, fenced and inline code."""
    if not excluded:
        policy = json.loads(Path(__file__).with_name('public-tree-exclusions.json').read_text())
        excluded, include = policy['exclude'], policy['include']
    # Git and database names also describe local runtime data.
    patterns = [re.escape(p).replace(r'\*', r'[^/\s`]*') for p in excluded
                if p not in ('.git', '*.db*') and not p.startswith('**/')]
    rules = {name: re.compile(pattern) for name, pattern in INTERNAL.items()}
    rules['excluded path'] = re.compile(r'(?<![\w.-])(?:' + '|'.join(patterns) + r')')
    allowed = re.compile(r'(?:' + '|'.join(map(re.escape, include)) + r')(?![\w./-])') if include else None
    failures = []
    sources = chain(root.glob('README*.md'), [root / 'CHANGELOG.md'], (root / 'docs').rglob('*'))
    for path in sources:
        name = path.relative_to(root).as_posix()
        if not path.is_file() or path.suffix.lower() not in {'.md', '.html', '.txt', '.json', '.jsonl', '.svg', '.mjs', '.css', '.example'}:
            continue
        if name not in include and any(fnmatch.fnmatchcase(name, p + '*' if p.endswith('/') else p) for p in excluded):
            continue
        for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
            line = line.replace('\\', '/')
            if name.startswith('docs/'):
                # Resolve code samples relative to the page as well as root paths.
                for raw in re.findall(r'(?<![\w/.-])(?:\.\.?/)+(?:[\w.-]+/)*[\w.-]+', line):
                    target = (path.parent / raw).resolve()
                    if target.is_relative_to(root):
                        line += ' ' + target.relative_to(root).as_posix()
            line = EXAMPLES.sub('', line)
            if allowed:
                line = allowed.sub('', line)
            for reason, rule in rules.items():
                if rule.search(line):
                    failures.append({'file': name, 'line': number, 'reason': reason})
    return failures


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
            target = repository_path(target, root)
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
    failures.extend(check_public_text(root, excluded, include))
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
            target = repository_path(target, root)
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
    failures.extend(check_public_text(root, excluded, include))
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
