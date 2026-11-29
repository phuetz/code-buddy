#!/usr/bin/env python3
"""Contrôle OCR des images de l'arbre Git : données personnelles dans les PIXELS.

Les balayages texte (git grep, gitleaks, scan-personal-data.py) lisent les
octets et les métadonnées, jamais ce qu'une capture d'écran affiche. Ce script
lit chaque média suivi par une révision, l'agrandit trois fois avec
`ffmpeg -vf scale=iw*3:ih*3`, le passe à Tesseract (fra+eng) et cherche :

- `gmail` (courriel personnel) ;
- `Users\\` (profil Windows) ;
- `/home/` (profil Unix ; Tesseract lit parfois `/hone/`) ;
- `D:\\` (dossier de travail Windows) ;
- le prénom et le nom de famille de l'auteur, lus dans les variables
  d'environnement CODEBUDDY_OCR_FIRST_NAME et CODEBUDDY_OCR_LAST_NAME. Ils ne
  sont jamais écrits dans le dépôt. Variable absente : le script refuse de
  tourner (jamais un zéro silencieux).

Les images animées (GIF, WebP, vidéos) sont échantillonnées à une image par
seconde (`--fps`), plus la première image. Les SVG sont du texte : leur source
est lue directement. La sortie ne publie jamais la valeur lue : fichier,
règle, nombre d'images où la règle tombe.

Dépendances : Python 3, ffmpeg, tesseract (langues fra et eng), Pillow pour
les formats que ffmpeg ne décode pas (ICNS). Aucun réseau.

Usage :
  CODEBUDDY_OCR_FIRST_NAME=… CODEBUDDY_OCR_LAST_NAME=… \\
    python3 scripts/scan-image-text.py --root . --revision HEAD [--json]
  python3 scripts/scan-image-text.py --self-test

Code de sortie : 0 si aucune trouvaille et aucune erreur, 1 sinon, 2 si la
configuration manque.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

FIRST_NAME_ENV = 'CODEBUDDY_OCR_FIRST_NAME'
LAST_NAME_ENV = 'CODEBUDDY_OCR_LAST_NAME'

RASTER = {'.png', '.jpg', '.jpeg', '.webp', '.bmp', '.ico', '.tif', '.tiff', '.avif', '.icns'}
ANIMATED = {'.gif', '.mp4', '.webm', '.mov', '.m4v', '.webp'}
TEXT_IMAGES = {'.svg'}
MEDIA = RASTER | ANIMATED | TEXT_IMAGES
# Tesseract refuse les images de plus de 32767 pixels de côté.
MAX_SIDE = 32000

# Confusions fréquentes de l'OCR sur une capture d'écran, appliquées lettre à
# lettre aux termes littéraux : un nom lu « Patrlce » reste trouvé.
OCR_CLASSES = {
    'i': '[il1|!íì]', 'l': '[il1|]', 'o': '[o0]', '0': '[o0]', 'e': '[eéèê]',
    'a': '[aàâ]', 'u': '[uùû]', 'c': '[cç]', 's': '[s5]', 'm': '(?:m|rn|nn)',
}


def ocr_tolerant(term):
    """Regex d'un terme, tolérante aux confusions de l'OCR, en mot entier."""
    parts = []
    for char in term.lower():
        if char in OCR_CLASSES:
            parts.append(OCR_CLASSES[char])
        elif char.isspace():
            parts.append(r'\s*')
        else:
            parts.append(re.escape(char))
    return re.compile(r'(?<![a-z0-9])' + ''.join(parts) + r'(?![a-z0-9])', re.IGNORECASE)


def build_rules(environ=os.environ):
    first = (environ.get(FIRST_NAME_ENV) or '').strip()
    last = (environ.get(LAST_NAME_ENV) or '').strip()
    if not first or not last:
        raise SystemExit(
            f'{FIRST_NAME_ENV} et {LAST_NAME_ENV} doivent être posées '
            '(prénom et nom de l\'auteur, jamais écrits dans le dépôt).')
    return {
        'gmail': re.compile(r'g\s*m\s*a\s*[il1|]\s*[il1|]', re.IGNORECASE),
        'profil-windows': re.compile(r'u\s*s\s*e\s*r\s*s\s*\\', re.IGNORECASE),
        'profil-unix': re.compile(r'/\s*h\s*[o0]\s*(?:m|n|rn|nn)\s*e\s*/', re.IGNORECASE),
        'lecteur-d': re.compile(r'(?<![a-z0-9])d\s*:\s*[\\|]', re.IGNORECASE),
        'prenom-auteur': ocr_tolerant(first),
        'nom-auteur': ocr_tolerant(last),
    }


def detect(text, rules):
    return sorted(name for name, rule in rules.items() if rule.search(text))


def run(cmd, timeout=600):
    return subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)


def to_png_with_pillow(source, target):
    from PIL import Image
    with Image.open(source) as image:
        if getattr(image, 'n_frames', 1) > 1:
            image.seek(0)
        image.convert('RGBA').save(target)


def frames(source, workdir, suffix, fps):
    """Extrait les images agrandies ×3 ; renvoie la liste des PNG produits."""
    out = workdir / 'frame-%05d.png'
    scale = (f'scale=iw*3:ih*3:flags=lanczos,'
             f"scale='min(iw,{MAX_SIDE})':'min(ih,{MAX_SIDE})':force_original_aspect_ratio=decrease")
    if suffix in ANIMATED:
        vf = f'select=eq(n\\,0)+gte(t-prev_selected_t\\,{1 / fps}),{scale}'
        cmd = ['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-vf', vf, '-vsync', 'vfr', str(out)]
    else:
        cmd = ['ffmpeg', '-v', 'error', '-y', '-i', str(source), '-vf', scale, '-frames:v', '1', str(out)]
    result = run(cmd)
    produced = sorted(workdir.glob('frame-*.png'))
    if result.returncode != 0 or not produced:
        # ICNS et quelques ICO : Pillow décode, ffmpeg agrandit.
        flat = workdir / 'pillow.png'
        to_png_with_pillow(source, flat)
        for leftover in produced:
            leftover.unlink()
        result = run(['ffmpeg', '-v', 'error', '-y', '-i', str(flat), '-vf', scale,
                      '-frames:v', '1', str(out)])
        produced = sorted(workdir.glob('frame-*.png'))
        if result.returncode != 0 or not produced:
            raise RuntimeError('ffmpeg n\'a produit aucune image')
    return produced


def ocr(png):
    result = run(['tesseract', str(png), 'stdout', '-l', 'fra+eng'])
    if result.returncode != 0:
        raise RuntimeError('tesseract a échoué')
    return result.stdout.decode('utf-8', 'replace')


def scan_one(name, data, rules, fps, tmp_root):
    suffix = Path(name).suffix.lower()
    if suffix in TEXT_IMAGES:
        text = data.decode('utf-8', 'replace')
        hits = detect(text, rules)
        return {'file': name, 'frames': 1, 'hits': {rule: 1 for rule in hits}}
    workdir = Path(tempfile.mkdtemp(prefix='ocr-', dir=tmp_root))
    try:
        source = workdir / ('source' + suffix)
        source.write_bytes(data)
        counts = {}
        produced = frames(source, workdir, suffix, fps)
        for png in produced:
            for rule in detect(ocr(png), rules):
                counts[rule] = counts.get(rule, 0) + 1
        return {'file': name, 'frames': len(produced), 'hits': counts}
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def tracked_media(root, revision):
    commit = subprocess.check_output(['git', 'rev-parse', revision], cwd=root, text=True).strip()
    listing = subprocess.check_output(['git', 'ls-tree', '-r', '-z', commit], cwd=root)
    entries = []
    for record in listing.split(b'\0'):
        if not record:
            continue
        meta, path = record.split(b'\t', 1)
        mode, kind, blob = meta.split()
        name = path.decode('utf-8', 'surrogateescape')
        if kind == b'blob' and mode != b'120000' and Path(name).suffix.lower() in MEDIA:
            entries.append((name, blob.decode()))
    return commit, entries


def scan(root, revision, fps=1.0, jobs=None, rules=None):
    rules = rules or build_rules()
    commit, entries = tracked_media(root, revision)
    tmp_root = tempfile.mkdtemp(prefix='scan-image-text-')
    results, errors = [], []

    def task(entry):
        name, blob = entry
        data = subprocess.check_output(['git', 'cat-file', 'blob', blob], cwd=root)
        try:
            return scan_one(name, data, rules, fps, tmp_root)
        except Exception as error:  # une panne ne vaut jamais un zéro
            return {'file': name, 'error': type(error).__name__}

    try:
        with ThreadPoolExecutor(max_workers=jobs or max(1, (os.cpu_count() or 2) // 2)) as pool:
            for item in pool.map(task, entries):
                (errors if 'error' in item else results).append(item)
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
    findings = [item for item in results if item['hits']]
    return {
        'commit': commit,
        'media': len(entries),
        'frames': sum(item['frames'] for item in results),
        'findings': sorted(findings, key=lambda item: item['file']),
        'errors': sorted(errors, key=lambda item: item['file']),
    }


def self_test():
    """Le banc se prouve : une image synthétique porte chaque marqueur."""
    from PIL import Image, ImageDraw, ImageFont
    fake = {FIRST_NAME_ENV: 'Zoltan', LAST_NAME_ENV: 'Quimbly'}
    rules = build_rules(fake)
    lines = ['Account: zq.test@gmail.com', 'C:\\Users\\zoltan\\AppData',
             'PS D:\\Work\\Projects>', 'cd /home/zoltan/fleet', 'Signed in as Zoltan Quimbly']
    font = None
    for candidate in ['/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf']:
        if Path(candidate).exists():
            font = ImageFont.truetype(candidate, 14)
    image = Image.new('RGB', (420, 24 * len(lines) + 10), 'white')
    draw = ImageDraw.Draw(image)
    for index, line in enumerate(lines):
        draw.text((6, 6 + 24 * index), line, fill='black', font=font)
    buffer = io.BytesIO()
    image.save(buffer, format='PNG')
    tmp_root = tempfile.mkdtemp(prefix='scan-image-text-self-')
    try:
        found = scan_one('synthetique.png', buffer.getvalue(), rules, 1.0, tmp_root)
        blank = io.BytesIO()
        Image.new('RGB', (420, 60), 'white').save(blank, format='PNG')
        clean = scan_one('vide.png', blank.getvalue(), rules, 1.0, tmp_root)
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)
    # Faux positifs connus à NE PAS lever : un scope npm qui contient le nom,
    # une route d'API, un lecteur en milieu de mot.
    negatives = ['@pquimbly/code-buddy', '/api/users/42', 'od:\\x', 'homework/notes']
    false_hits = {text: detect(text, rules) for text in negatives if detect(text, rules)}
    missing = sorted(set(rules) - set(found['hits']))
    report = {'attendu': sorted(rules), 'trouve': sorted(found['hits']), 'manquant': missing,
              'image_vide': clean['hits'], 'faux_positifs': false_hits}
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return int(bool(missing or clean['hits'] or false_hits))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--root', type=Path, default=Path('.'))
    parser.add_argument('--revision', default='HEAD')
    parser.add_argument('--fps', type=float, default=1.0, help='échantillonnage des médias animés')
    parser.add_argument('--jobs', type=int, default=None)
    parser.add_argument('--json', action='store_true', help='sortie JSON complète')
    parser.add_argument('--self-test', action='store_true')
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    try:
        rules = build_rules()
    except SystemExit as error:
        print(error, file=sys.stderr)
        return 2
    result = scan(args.root.resolve(), args.revision, args.fps, args.jobs, rules)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"révision {result['commit'][:10]} : {result['media']} médias, "
              f"{result['frames']} images lues, {len(result['findings'])} fichiers signalés, "
              f"{len(result['errors'])} erreurs")
        for item in result['findings']:
            hits = ', '.join(f'{rule}×{count}' for rule, count in sorted(item['hits'].items()))
            print(f"  {item['file']} : {hits}")
        for item in result['errors']:
            print(f"  ERREUR {item['file']} : {item['error']}")
    return int(bool(result['findings'] or result['errors']))


if __name__ == '__main__':
    raise SystemExit(main())
