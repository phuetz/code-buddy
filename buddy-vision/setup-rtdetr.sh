#!/usr/bin/env bash
# Installation facultative du détecteur RT-DETRv2 (Apache-2.0).
#   ./setup-rtdetr.sh                           CPU
#   CODEBUDDY_VISION_GPU=true ./setup-rtdetr.sh  GPU NVIDIA (environ 3,5 Go de paquets)
set -euo pipefail
cd "$(dirname "$0")"
venv="${BUDDY_VISION_VENV:-.venv}"
"$venv/bin/python" -m pip --version >/dev/null 2>&1 || python3 -m venv --clear "$venv"

if [ "${CODEBUDDY_VISION_GPU:-}" = "true" ]; then
  # onnxruntime et onnxruntime-gpu fournissent le même module : un seul des deux.
  "$venv/bin/python" -m pip uninstall -y -q onnxruntime
  "$venv/bin/python" -m pip install -q "onnxruntime-gpu[cuda,cudnn]==1.23.2" "nvidia-cublas-cu12==12.8.4.1"
else
  "$venv/bin/python" -m pip install -q "onnxruntime==1.23.2"
fi
"$venv/bin/python" -m pip install -q numpy opencv-python websocket-client

# URL, empreinte et destination viennent de la configuration validée (surcharge comprise).
"$venv/bin/python" - <<'PY'
import hashlib
import os
import urllib.request

import rtdetr

config = rtdetr.load_config()
target = config["modelPath"]


def digest(path):
    result = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            result.update(block)
    return result.hexdigest()


if os.path.isfile(target) and digest(target) == config["modelSha256"]:
    print(f"[setup] modèle déjà présent : {target}")
else:
    os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
    partial = f"{target}.{os.getpid()}.part"
    try:
        urllib.request.urlretrieve(config["modelUrl"], partial)
        if digest(partial) != config["modelSha256"]:
            raise SystemExit("[setup] empreinte SHA-256 inattendue : modèle refusé")
        os.replace(partial, target)
    finally:
        if os.path.exists(partial):
            os.remove(partial)
    print(f"[setup] modèle installé : {target}")
PY
echo "[setup] lancer : BUDDY_VISION_PERSON_BACKEND=rtdetr $venv/bin/python watch.py"
