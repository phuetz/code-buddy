"""Poids TRELLIS.2 forme seule et DINOv3 déjà consenti pour le travail Colab."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tarfile
import urllib.request

import runpy

setup = runpy.run_path(str(Path(__file__).with_name('stablegen-setup.py')))
ROOT, BASE, download = setup['ROOT'], setup['BASE'], setup['download']


def main():
    path = download('https://huggingface.co/microsoft/TRELLIS.2-4B/resolve/main/pipeline.json', ROOT / 'downloads/pipeline-complete.json')
    config = json.loads(path.read_text())
    # Évite le téléchargement de poids de texture inutilisés : le pipeline B
    # produit uniquement la forme. Les samplers et leurs paramètres restent ceux
    # du pipeline officiel. La texture vient ensuite de SDXL dans StableGen.
    config['args']['models'] = {k: v for k, v in config['args']['models'].items() if not k.startswith('tex_')}
    model_dir = BASE / 'models/trellis2'
    model_dir.mkdir(parents=True, exist_ok=True)
    (model_dir / 'pipeline.json').write_text(json.dumps(config, indent=2))
    tasks = []
    paths = list(config['args']['models'].values()) + ['ckpts/shape_enc_next_dc_f16c32_fp16']
    for name in paths:
        if name.startswith('ckpts/'):
            repo, relative = 'microsoft/TRELLIS.2-4B', name
        else:
            a = name.split('/')
            repo, relative = '/'.join(a[:2]), '/'.join(a[2:])
        for extension in ['.json', '.safetensors']:
            tasks.append(('https://huggingface.co/' + repo + '/resolve/main/' + relative + extension, model_dir / (relative + extension)))
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(download, url, target) for url, target in tasks]
        for future in futures:
            future.result()
    dino_dir = BASE / 'models/dinov3'
    dino_dir.mkdir(parents=True, exist_ok=True)
    # Aucun token, aucune nouvelle connexion au compte Hugging Face.
    with tarfile.open(ROOT / 'input/dinov3.tar.gz') as archive:
        for member in archive:
            if member.isfile() and Path(member.name).name in ['model.safetensors', 'config.json', 'LICENSE.md', 'snapshot-provenance.json']:
                (dino_dir / Path(member.name).name).write_bytes(archive.extractfile(member).read())
    (ROOT / 'logs/shape-assets.done').write_text('OK\n')


if __name__ == '__main__':
    main()
