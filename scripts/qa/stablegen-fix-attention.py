"""Sélection explicite du backend dans notre worker privé comfy-env.

Le backend demandé dans LoadTrellis2Models n'est pas propagé par cette version
de comfy-sparse-attn. Dense : PyTorch ; varlen : FlashAttention précompilé.
"""
from pathlib import Path
import comfy_env


def main():
    path = Path(comfy_env.__file__).parent / 'isolation/workers/_persistent_worker.py'
    text = path.read_text(encoding='utf-8')
    marker = '# Lisa: explicit attention selection'
    if marker in text:
        print('ALREADY_PATCHED', path)
        return
    anchor = '            folder_paths.base_path = _user_dir\n'
    assert text.count(anchor) == 1
    lines = [marker,
        'if os.environ.get("LISA_STABLEGEN_FLASH_ATTENTION") == "1":',
        '    import comfy.cli_args as _lisa_cli',
        '    _lisa_cli.args.use_pytorch_cross_attention = True',
        '    _lisa_cli.args.use_sage_attention = False',
        '    from flash_attn import flash_attn_varlen_func as _lisa_flash',
        '    import comfy_sparse_attn.varlen as _lisa_varlen',
        '    _lisa_varlen._varlen_fn = _lisa_flash',
        '    _lisa_varlen._varlen_backend = "flash"',
        '    print("[Lisa] dense=PyTorch, varlen=FlashAttention", file=sys.stderr, flush=True)',
    ]
    path.with_suffix('.py.lisa-before-attention').write_text(text, encoding='utf-8')
    path.write_text(text.replace(anchor, anchor + '\n'.join('            ' + line for line in lines) + '\n'), encoding='utf-8')
    print('PATCHED', path)


if __name__ == '__main__':
    main()
