# GPU node (2× RTX 3090) — ComfyUI + LoRA Lisa

Exemple à adapter à votre poste Windows. Remplacez `192.0.2.42`, le compte SSH et les chemins.
Le calcul utilise ici le premier GPU et ComfyUI le second.

## Services

| Service | URL | Notes |
|---------|-----|--------|
| **ComfyUI** | `http://192.0.2.42:8188` | Démarrer avec le script ci-dessous (GPU1) |
| **Voicebox** | `http://192.0.2.42:17493` | Facultatif |
| **Ollama** | `http://192.0.2.42:11434` | |

## Démarrer ComfyUI (Hub → SSH)

```bash
# Session longue (ne pas fermer le shell tant que Comfy doit rester up)
ssh -o ServerAliveInterval=30 user@192.0.2.42 \
  'cmd /c "set CUDA_VISIBLE_DEVICES=1&& cd /d C:\Example\ComfyUI&& C:\Example\ComfyUI\venv\Scripts\python.exe main.py --listen 192.0.2.42 --port 8188 --disable-auto-launch"'
```

Vérif : `curl -s -o /dev/null -w '%{http_code}\n' http://192.0.2.42:8188/`

## Brancher Hub sur GPU node

```bash
export CODEBUDDY_IMAGE_PROVIDER=comfyui
export COMFYUI_URL=http://192.0.2.42:8188
export CODEBUDDY_IMAGE_MODEL=sd_turbo.safetensors
export CODEBUDDY_LORA_INFER_CHECKPOINT=sd_turbo.safetensors
export CODEBUDDY_COMFYUI_LORA=auto   # lisa.safetensors si installé

buddy lora selfie --mood tender
```

## Dataset + train offline (sans FAL / sans HF)

Chemins GPU node :

| | |
|--|--|
| Images | `C:\Example\lisa-lora\images` (sync depuis Hub) |
| Checkpoint monostack | `C:\Example\ComfyUI\models\checkpoints\sd_turbo.safetensors` |
| Sortie LoRA | `C:\Example\ComfyUI\models\loras\lisa.safetensors` |
| Script | `C:\Example\lisa-lora\train-lisa-lora-comfy.py` |

Sync dataset (depuis Hub) :

```bash
ssh user@192.0.2.42 'cmd /c "mkdir C:\Example\lisa-lora\images"'
scp .codebuddy/lora/lisa/images/* user@192.0.2.42:"C:/Example/lisa-lora/images/"
scp scripts/gpuNode/train-lisa-lora-comfy.py user@192.0.2.42:"C:/Example/lisa-lora/train-lisa-lora-comfy.py"
```

Train (GPU0, 1000 steps, ~quelques minutes sur 3090) :

```bash
ssh -o ServerAliveInterval=30 user@192.0.2.42 \
  'cmd /c "set CUDA_VISIBLE_DEVICES=0&& set PYTHONIOENCODING=utf-8&& cd /d C:\Example\ComfyUI&& C:\Example\ComfyUI\venv\Scripts\python.exe C:\Example\lisa-lora\train-lisa-lora-comfy.py --checkpoint C:\Example\ComfyUI\models\checkpoints\sd_turbo.safetensors --images C:\Example\lisa-lora\images --out C:\Example\ComfyUI\models\loras\lisa.safetensors --steps 1000 --trigger ohwx_lisa --rank 16 --batch 1 --size 512 --save-every 250"'
```

> Shell distant = **PowerShell** : toujours wrapper la commande dans `cmd /c "..."` avec des `&&` à l’intérieur.

## Choix du modèle

Cet exemple utilise `sd_turbo.safetensors`. Vérifiez l’intégrité du fichier avant de le charger.

## Scripts repo

- `scripts/gpuNode/train-lisa-lora-comfy.py` — train offline via loader Comfy + peft
- `scripts/gpuNode/start-comfyui.ps1` — helper local GPU node
- `scripts/gpuNode/train-lisa-lora.py` — tentative diffusers (nécessite configs HF non gated)

## Notes

- Anti-dépendance / persona inchangés côté Code Buddy.
- Après entraînement, tester avec `CODEBUDDY_COMFYUI_LORA=lisa`.
- Ne pas tuer la session SSH qui héberge Comfy tant qu’on en a besoin (pas de service Windows auto encore).
