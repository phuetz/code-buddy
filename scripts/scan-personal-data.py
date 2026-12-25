#!/usr/bin/env python3
"""Contrôle indépendant C-05 : octets de l'arbre Git et métadonnées des médias.

Dépendances de vérification : Python, Pillow et ffprobe. Aucun réseau.
Les résultats ne publient jamais les valeurs détectées.
"""
import argparse
import io
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import unquote

IDENTITY = 'pat' + 'ri(?:ce)?'
PATH_IDENTITY = 'pat' + '(?:ri(?:ce)?)?'
# Les motifs restent découpés. Les recoller dans CE script en ferait lui-même
# un résultat du balayage (réserve 4). On ne les reconstitue pas.
PATTERNS = {
    'chemin-prive': re.compile(
        rf'(?:/(?:home|data|users|media)/|/mnt/[a-z]/users/|[a-z]:/users/){PATH_IDENTITY}(?:/|\b)'),
    'domaine-prive': re.compile('pat' + 'rice' + 'hu' + r'etz\.fr'),
    'partage': re.compile('videos' + '/partage'),
    'lecteur-partage': re.compile('z:/' + 'partage'),
    'workspace': re.compile('cascade' + 'projects'),
    'home-aplati': re.compile('cusers' + 'patri'),
    'noeud-gpu': re.compile('dark' + 'star'),
    'noeud-local': re.compile('mini' + 'star'),
    'reseau': re.compile('100' + r'\.73[.-]'),
    # Persona privée (décision de l'auteur, 31/10/2026) : mot entier.
    'persona-privee': re.compile(r'\b' + 'ja' + r'de\b'),
}

EMAIL_PATTERN = re.compile(r'\b[a-z0-9][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}\b')
# Empreinte du courriel privé exact après normalisation en minuscules.
PRIVATE_EMAIL_DIGESTS = {
    'a8ac62f01d28c07c98a7ac408ff26778385371ad8c32f87c0fa8ed11036b2a77',
}


# Longueur minimale 32. L'empreinte de 30 caractères (étiquette de banc peu
# entropique, réserve 5) est retirée : une fenêtre glissante de 30 produit
# trop de collisions. Aucune valeur secrète n'est publiée ici.
MIN_RETIRED_PREIMAGE = 32
# Aucun rapport exempté (31/10/2026) : les trois rapports d'octobre qui
# portaient des chemins absolus ont été réécrits avec des marqueurs neutres.
# La fonction reste pour qu'une exemption future soit un choix explicite.
HISTORICAL_PATH_REPORTS = set()


def historical_report(name):
    return name.replace('\\', '/') in HISTORICAL_PATH_REPORTS
RETIRED_DIGESTS = {
    'e53b61a169e4c13787fdf9545bdc3b8c9e2258a8d26e96b4e78d2bcc17b395f5': 64,
    '4351146af7d2ecd68af6bf43ad5ea01a47cb531dc67e293f7abda9f80417cd7c': 32,
}


def retired_secret(text):
    lengths = {length for length in RETIRED_DIGESTS.values() if length >= MIN_RETIRED_PREIMAGE}
    if not lengths:
        return False
    for match in re.finditer(rf'[A-Za-z0-9_-]{{{min(lengths)},}}', text):
        token = match.group().encode('ascii')
        for length in lengths:
            for offset in range(len(token) - length + 1):
                digest = hashlib.sha256(token[offset:offset + length]).hexdigest()
                if digest in RETIRED_DIGESTS:
                    return True
    return False


def detect(name, data, metadata=''):
    """Inclut tous les octets, NUL compris, et le UTF-16 à tout alignement."""
    raw = data.decode('latin1')
    views = [name, data.decode('utf-8', errors='replace'), metadata]
    for pattern, encoding in ([] if b'\0' not in data else [(r'(?:[\x20-\x7e]\x00){4,}', 'utf-16le'),
                              (r'(?:\x00[\x20-\x7e]){4,}', 'utf-16be')]):
        views.extend(match.group().encode('latin1').decode(encoding)
                     for match in re.finditer(pattern, raw))
    text = '\n'.join(views)
    for _ in range(3):
        if '%' not in text:
            break
        text = unquote(text)
    retired = retired_secret(text)
    text = re.sub(r'\\+', '/', text).lower()
    rules = [rule for rule, pattern in PATTERNS.items() if pattern.search(text)]
    if any(hashlib.sha256(match.group().encode('ascii')).hexdigest() in PRIVATE_EMAIL_DIGESTS
           for match in EMAIL_PATTERN.finditer(text)):
        rules.append('courriel')
    return rules + (['secret-retire'] if retired else [])


def image_metadata(data):
    """Pillow décompresse aussi les blocs PNG zTXt/iTXt et expose EXIF/XMP."""
    from PIL import Image
    with Image.open(io.BytesIO(data)) as image:
        info = dict(image.info)
        exif = image.getexif()
        info['exif-decoded'] = dict(exif)
        for tag in [0x8769, 0x8825]:
            if tag in exif:
                info[f'ifd-{tag}'] = exif.get_ifd(tag)
        gps = bool(info.get('ifd-34853'))
        # Lire les champs XMP que les versions récentes de Pillow exposent.
        if hasattr(image, 'getxmp'):
            info['xmp-decoded'] = image.getxmp()
        return str(info), gps


def image_ocr(data):
    """Offline OCR, from the audited bytes. Never return recognized values in a report."""
    from PIL import Image
    output = io.BytesIO()
    with Image.open(io.BytesIO(data)) as source:
        # Tesseract does not accept every Pillow format. Normalize in memory.
        source.convert('RGB').save(output, format='PNG')
    texts = []
    for mode in ['3', '11']:
        result = subprocess.run(
            ['tesseract', 'stdin', 'stdout', '-l', 'eng+fra', '--psm', mode],
            input=output.getvalue(), capture_output=True, check=True, timeout=45,
            env={**os.environ, 'OMP_THREAD_LIMIT': '1'})
        texts.append(result.stdout.decode('utf-8', errors='replace'))
    return '\n'.join(texts)


def ocr_rules(text):
    rules = detect('', b'', text)
    if re.search(r'\b' + IDENTITY + r'\b|\bhu' + r'etz\b', text, re.I):
        rules.append('identite-image')
    if re.search(r'@(?:gmail|icloud)\.com\b', text, re.I):
        rules.append('courriel-image')
    return sorted(set(rules))


def metadata(name, data, root):
    suffix = Path(name).suffix.lower()
    if suffix in {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.tif', '.tiff', '.bmp'}:
        text, gps = image_metadata(data)
        return text, 'image', gps
    if suffix in {'.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.ogg', '.flac'}:
        # Sonder le blob Git demandé, indépendamment du média de travail.
        # TMPDIR permet d'isoler la copie ; elle disparaît aussi si ffprobe échoue.
        with tempfile.TemporaryDirectory(prefix='codebuddy-media-scan-') as temporary:
            path = Path(temporary) / ('media' + suffix)
            path.write_bytes(data)
            result = subprocess.run(['ffprobe', '-v', 'error', '-show_entries',
                                     'format_tags:stream_tags:chapter_tags', '-of', 'json', str(path)],
                                    capture_output=True, check=True, timeout=30)
        return result.stdout.decode('utf-8'), 'audio-video', False
    return '', None, False


def scan(root, revision, progress=False, ocr=False):
    commit = subprocess.check_output(['git', 'rev-parse', revision], cwd=root, text=True).strip()
    archive = subprocess.check_output(['git', 'archive', '--format=tar', commit], cwd=root)
    with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
        items = [(member.name, member.linkname.encode() if member.issym()
                  else tree.extractfile(member).read(), member.issym())
                 for member in tree if member.isfile() or member.issym()]
    return scan_items(root, items, commit, progress, ocr)


def scan_directory(root, progress=False, ocr=False):
    """Scan an exported tree without requiring or creating a Git repository."""
    if not root.is_dir():
        raise ValueError('export root must be an existing directory')
    items = []
    for path in sorted(root.rglob('*')):
        if '.git' in path.relative_to(root).parts:
            raise ValueError('export contains Git metadata')
        if path.is_symlink():
            items.append((path.relative_to(root).as_posix(), str(path.readlink()).encode(), True))
        elif path.is_file():
            items.append((path.relative_to(root).as_posix(), path.read_bytes(), False))
    return scan_items(root, items, None, progress, ocr)


def scan_items(root, items, commit, progress, ocr):
    findings, errors = [], []
    counts = {'files': 0, 'bytes': 0, 'images': 0, 'audio_video': 0, 'symlinks': 0}
    ocr_cache = {}
    for name, data, symlink in items:
        if symlink:
            counts['symlinks'] += 1
        counts['files'] += 1
        if progress and counts['files'] % 1000 == 0:
            print(f"Fichiers contrôlés : {counts['files']}", file=sys.stderr, flush=True)
        counts['bytes'] += len(data)
        text = ''
        gps = False
        pixel_rules = []
        if not symlink:
            try:
                text, kind, gps = metadata(name, data, root)
                if kind:
                    counts['images' if kind == 'image' else 'audio_video'] += 1
                if kind == 'image' and ocr:
                    digest = hashlib.sha256(data).hexdigest()
                    if digest not in ocr_cache:
                        ocr_cache[digest] = ocr_rules(image_ocr(data))
                    pixel_rules = ocr_cache[digest]
            except Exception as error:
                # Une panne du lecteur ne produit jamais un certificat à zéro.
                errors.append({'file': name, 'error': type(error).__name__})
        rules = [] if historical_report(name) else detect(name, data, text) + pixel_rules
        if gps and not historical_report(name):
            rules.append('coordonnees-gps')
        if rules:
            findings.append({'file': name, 'rules': sorted(set(rules))})
    return {'commit': commit, **counts, 'ocr': ocr, 'ocr_unique_images': len(ocr_cache),
            'findings': findings, 'errors': errors}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--revision', help='Git revision (default HEAD in a repository)')
    parser.add_argument('--progress', action='store_true')
    parser.add_argument('--ocr', action='store_true', help='Offline Tesseract OCR (eng+fra); missing/broken OCR fails closed')
    parser.add_argument('--directory', action='store_true', help='Scan all files of an exported tree, without Git')
    args = parser.parse_args()
    root = args.root.resolve()
    # Do not discover a parent's repository, or hide broken local Git metadata.
    directory = args.directory or not os.path.lexists(root / '.git')
    if directory and args.revision is not None:
        parser.error('--revision requires a Git repository, not directory mode')
    result = (scan_directory(root, args.progress, args.ocr) if directory
              else scan(root, args.revision or 'HEAD', args.progress, args.ocr))
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(bool(result['findings'] or result['errors']))


if __name__ == '__main__':
    raise SystemExit(main())
