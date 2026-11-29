"""Correction locale de comfy-env 0.3.89 : propage le dossier des poids au worker.

Modifie uniquement le venv privé qui exécute ce fichier. Conserve l'isolation.
"""
from pathlib import Path
import comfy_env


def main():
    base = Path(comfy_env.__file__).parent
    patches = [
        (base / 'isolation/workers/_persistent_worker.py', '            ', '_user_dir'),
        (base / 'isolation/metadata.py', '        ', '_comfyui_user_dir'),
    ]
    for path, indent, variable in patches:
        text = path.read_text(encoding='utf-8')
        marker = '# Lisa: propagate the isolated model directory'
        if marker in text:
            print('ALREADY_PATCHED', path)
            continue
        anchor = indent + 'folder_paths.base_path = ' + variable + '\n'
        if text.count(anchor) != 1:
            raise ValueError('Version différente, vérifier le correctif : ' + str(path))
        lines = [marker,
            '_lisa_model_dir = os.environ.get("LISA_STABLEGEN_MODELS_DIR")',
            'if _lisa_model_dir:',
            '    _old_models = folder_paths.models_dir',
            '    folder_paths.models_dir = _lisa_model_dir',
            '    for _key, (_paths, _ext) in list(folder_paths.folder_names_and_paths.items()):',
            '        _paths = [_lisa_model_dir + p[len(_old_models):] if p.startswith(_old_models) else p for p in _paths]',
            '        folder_paths.folder_names_and_paths[_key] = (_paths, _ext)',
            '    print("[Lisa] isolated models: " + _lisa_model_dir, file=sys.stderr)',
        ]
        replacement = anchor + '\n'.join(indent + line for line in lines) + '\n'
        path.with_suffix(path.suffix + '.lisa-original').write_text(text, encoding='utf-8')
        path.write_text(text.replace(anchor, replacement), encoding='utf-8')
        print('PATCHED', path)


if __name__ == '__main__':
    main()
