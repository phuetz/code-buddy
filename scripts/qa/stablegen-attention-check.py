"""Vérifie le binaire CUDA FlashAttention contre SDPA sur de petits tenseurs."""
import json
import os
import time

os.environ.setdefault('CUDA_VISIBLE_DEVICES', '1')
import torch
import torch.nn.functional as F
from flash_attn import flash_attn_varlen_func

start = time.monotonic()
torch.manual_seed(18)
q, k, v = [torch.randn(128, 8, 64, device='cuda', dtype=torch.bfloat16) for _ in range(3)]
cu = torch.tensor([0, 64, 128], device='cuda', dtype=torch.int32)
actual = flash_attn_varlen_func(q, k, v, cu, cu, 64, 64)
parts = []
for low, high in [(0, 64), (64, 128)]:
    tensors = [x[low:high].transpose(0, 1).unsqueeze(0) for x in [q, k, v]]
    parts.append(F.scaled_dot_product_attention(*tensors).squeeze(0).transpose(0, 1))
expected = torch.cat(parts)
error = float((actual - expected).abs().max())
print(json.dumps({'flash_vs_torch_max_abs': error, 'seconds': time.monotonic() - start,
    'dtype': str(q.dtype), 'device': torch.cuda.get_device_name(0)}), flush=True)
assert error < 0.03
print('FLASH_MICRO_OK', flush=True)
