#!/usr/bin/env python3
"""Copie minimale et temporaire pour éprouver le patch, sans config ni .git.

Usage: python3 scripts/alexa-preparer-tests.py --destination _qa/alexa-terminal/rejeu
Le dossier doit être neuf. Supprimer cette copie après les essais.
"""
import argparse
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FILES = ['lambda/lambda_function.py', 'lambda/requirements.txt',
         'skill-package/interactionModels/custom/fr-FR.json', 'skill-package/skill.json']


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, default=ROOT.parent / 'alexa-skills' / 'LisaMaison',
                        help='skill source (défaut : ../alexa-skills/LisaMaison, à côté du dépôt)')
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--patch', type=Path, default=ROOT / 'livrables/lisamaison.patch',
                        help='patch cumulatif LisaMaison fourni avec les livrables privés')
    args = parser.parse_args()
    destination = args.destination.resolve()
    if not destination.is_relative_to(ROOT / '_qa'):
        parser.error('la copie doit être sous _qa/ du dossier fourni')
    patch_file = args.patch.resolve()
    if not patch_file.is_file():
        parser.error('patch LisaMaison absent ; préciser --patch /chemin/vers/lisamaison.patch')
    destination.mkdir(parents=True, exist_ok=False)
    for relative in FILES:
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(args.source / relative, target)
    subprocess.run(['patch', '--batch', '--forward', '-p1', '-i', str(patch_file)],
                   cwd=destination, check=True)
    print('Patch appliqué à la copie minimale ; lisa_config.py et .git absents.')


if __name__ == '__main__':
    main()
