"""Installation Windows isolée, archives publiques uniquement (aucun clone).

À exécuter avec le Python du ComfyUI existant. Ne modifie pas ce ComfyUI.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request
import zipfile

ROOT = Path(os.environ.get('LISA_STABLEGEN_ROOT', 'C:/flotte/lisa-stablegen-20261018'))
BASE = ROOT / 'comfy'
COMFY_SOURCE = Path(os.environ.get('LISA_COMFY_SOURCE', 'D:/DEV/ComfyUI'))


def download(url, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        print('DOWNLOAD', url, '->', target, flush=True)
        subprocess.run(['curl.exe', '-fL', '--retry', '3', '-o', str(target) + '.part', url], check=True)
        Path(str(target) + '.part').replace(target)
    digest = hashlib.file_digest(target.open('rb'), 'sha256').hexdigest()
    print('SHA256', digest, target, flush=True)
    return target


def archive(repo, target):
    manifest = target / '.lisa-install-source.json'
    if target.exists():
        if manifest.exists():
            print('ARCHIVE_ALREADY_INSTALLED', manifest.read_text(), flush=True)
        else:
            print('ARCHIVE_EXISTS_UNVERSIONED', target, 'consulter la trace de première installation', flush=True)
        return
    request = urllib.request.Request('https://api.github.com/repos/' + repo + '/commits/main', headers={'User-Agent': 'Lisa-StableGen-QA'})
    with urllib.request.urlopen(request, timeout=60) as response:
        sha = json.load(response)['sha']
    path = download('https://api.github.com/repos/' + repo + '/zipball/' + sha, ROOT / 'downloads' / (repo.split('/')[-1] + '-' + sha + '.zip'))
    if not target.exists():
        with zipfile.ZipFile(path) as z:
            prefix = z.namelist()[0].split('/')[0] + '/'
            for member in z.infolist():
                relative = member.filename.removeprefix(prefix)
                if not relative or member.is_dir():
                    continue
                dest = target / relative
                if '..' in Path(relative).parts or Path(relative).is_absolute() or Path(relative).drive:
                    raise ValueError(relative)
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(z.read(member))
    manifest.write_text(json.dumps({'repo': repo, 'commit': sha, 'archive': path.name}, indent=2), encoding='utf-8')
    print('ARCHIVE', repo, sha, flush=True)


def main():
    for name in ['input', 'output', 'temp', 'user', 'custom_nodes']:
        (BASE / name).mkdir(parents=True, exist_ok=True)
    env_python = ROOT / 'venv/Scripts/python.exe'
    if not env_python.exists():
        subprocess.run([sys.executable, '-m', 'venv', '--system-site-packages', str(ROOT / 'venv')], check=True)
        shared = (COMFY_SOURCE / 'venv/Lib/site-packages').as_posix()
        (ROOT / 'venv/Lib/site-packages/existing-comfy.pth').write_text(shared + '\n')
    archive('cubiq/ComfyUI_IPAdapter_plus', BASE / 'custom_nodes/ComfyUI_IPAdapter_plus')
    archive('PozzettiAndrea/ComfyUI-TRELLIS2', BASE / 'custom_nodes/ComfyUI-TRELLIS2')
    archive('PozzettiAndrea/ComfyUI-GeometryPack', BASE / 'custom_nodes/ComfyUI-GeometryPack')
    # SDXL + ControlNet + IPAdapter; FLUX and Native PBR are excluded.
    models = [
        ('stabilityai/stable-diffusion-xl-base-1.0', 'sd_xl_base_1.0.safetensors', 'checkpoints/sd_xl_base_1.0.safetensors'),
        ('xinsir/controlnet-depth-sdxl-1.0', 'diffusion_pytorch_model.safetensors', 'controlnet/controlnet_depth_sdxl.safetensors'),
        ('h94/IP-Adapter', 'sdxl_models/ip-adapter-plus_sdxl_vit-h.safetensors', 'ipadapter/ip-adapter-plus_sdxl_vit-h.safetensors'),
        ('h94/IP-Adapter', 'models/image_encoder/model.safetensors', 'clip_vision/CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors'),
    ]
    for repo, filename, target in models:
        download('https://huggingface.co/' + repo + '/resolve/main/' + filename, BASE / 'models' / target)
    subprocess.run([str(env_python), '-m', 'pip', 'install', '-r', str(BASE / 'custom_nodes/ComfyUI-TRELLIS2/requirements.txt')], check=True)
    # Les paquets partagés via .pth peuvent annoncer uv installé sans son
    # exécutable dans le venv privé. Installer explicitement le binaire privé.
    subprocess.run([str(env_python), '-m', 'pip', 'install', '--ignore-installed', '--no-deps', 'uv==0.11.7'], check=True)
    os.environ['PATH'] = str(env_python.parent) + os.pathsep + os.environ['PATH']
    subprocess.run([str(env_python), str(BASE / 'custom_nodes/ComfyUI-TRELLIS2/install.py')], check=True, cwd=BASE / 'custom_nodes/ComfyUI-TRELLIS2')
    (ROOT / 'logs/assets.done').write_text('OK\n')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        import traceback
        traceback.print_exc()
        (ROOT / 'logs/assets.done').write_text('FAILED\n')
        raise
