"""Détection de personnes avec RT-DETRv2 (ONNX Runtime), CPU ou GPU NVIDIA.

Module optionnel : rien n'est importé tant que BUDDY_VISION_PERSON_BACKEND=rtdetr
n'est pas choisi. Le GPU demande en plus CODEBUDDY_VISION_GPU=true ; au moindre
refus, le même modèle tourne sur CPU et la raison est écrite une fois.
"""
import json
import os
import subprocess
import sys

import cv2
import numpy as np

DEFAULTS_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "src", "config", "data", "vision-rtdetr.json",
)
CUDA = "CUDAExecutionProvider"
CPU = "CPUExecutionProvider"


def _valid(key, value) -> bool:
    if key in ("modelUrl", "modelSha256", "modelPath"):
        return isinstance(value, str) and bool(value.strip())
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if key == "threshold":
        return 0 < value < 1
    if key == "personClassId":
        return isinstance(value, int) and value >= 0
    return isinstance(value, int) and value > 0


def codebuddy_home(env) -> str:
    return env.get("CODEBUDDY_HOME") or os.path.expanduser("~/.codebuddy")


def load_config(env=None, defaults_path: str = DEFAULTS_PATH, log=None) -> dict:
    """Valeurs livrées, puis surcharge $CODEBUDDY_HOME/vision-rtdetr.json champ par champ."""
    env = os.environ if env is None else env
    log = log or _log
    with open(defaults_path, encoding="utf-8") as handle:
        config = json.load(handle)
    home = codebuddy_home(env)
    override_path = os.path.join(home, "vision-rtdetr.json")
    try:
        with open(override_path, encoding="utf-8") as handle:
            override = json.load(handle)
        if not isinstance(override, dict):
            raise ValueError("objet JSON attendu")
    except FileNotFoundError:
        override = {}
    except (OSError, ValueError) as exc:
        log(f"surcharge ignorée ({override_path}) : {exc}")
        override = {}
    for key, value in override.items():
        if key in config and _valid(key, value):
            config[key] = value
        else:
            log(f"champ de surcharge ignoré : {key}")
    requested = env.get("BUDDY_VISION_RTDETR_MODEL", "").strip() or config.get("modelPath")
    config["modelPath"] = os.path.expanduser(
        requested or os.path.join(home, "vision", "models", "rtdetr_v2_r18vd.onnx"),
    )
    return config


def preprocess(frame, size: int):
    """BGR -> tenseur RGB [0, 1] NCHW, redimensionné sans bandes (préprocesseur du modèle)."""
    resized = cv2.resize(frame, (size, size), interpolation=cv2.INTER_LINEAR)
    rgb = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
    return np.ascontiguousarray(rgb.transpose(2, 0, 1)[None], dtype=np.float32) / 255.0


def decode(logits, boxes, width: int, height: int, threshold: float, class_id: int):
    """[(score, x1, y1, x2, y2)] en pixels, triés ; RT-DETR n'a pas besoin de NMS."""
    scores = 1.0 / (1.0 + np.exp(-logits[0]))
    best = scores.argmax(axis=1)
    found = []
    for query in np.nonzero((best == class_id) & (scores[:, class_id] >= threshold))[0]:
        cx, cy, w, h = (float(value) for value in boxes[0][query])
        found.append((
            float(scores[query, class_id]),
            (cx - w / 2) * width, (cy - h / 2) * height,
            (cx + w / 2) * width, (cy + h / 2) * height,
        ))
    found.sort(key=lambda item: (-item[0], item[1], item[2]))
    return found


def _log(message: str) -> None:
    print(f"[vision] rtdetr : {message}", file=sys.stderr, flush=True)


def query_free_vram() -> str:
    return subprocess.run(
        ["nvidia-smi", "--query-gpu=index,memory.free", "--format=csv,noheader,nounits"],
        capture_output=True, text=True, timeout=10, check=True,
    ).stdout


class RtDetrOnnx:
    """Session ONNX Runtime ; `device` dit où l'inférence tourne réellement."""

    def __init__(self, model_path: str, config: dict, gpu: bool, ort=None, smi=None, log=None):
        if ort is None:
            import onnxruntime as ort  # noqa: PLC0415 - dépendance optionnelle
        self.ort, self.model_path, self.config = ort, model_path, config
        self.log = log or _log
        self.device = "cpu"
        self.session = None
        if gpu:
            try:
                self.session = self._cuda_session(smi or query_free_vram)
                self.device = "cuda"
                self.log("inférence sur GPU NVIDIA (CUDA)")
            except Exception as exc:  # toute cause de refus mène au CPU
                self.log(f"GPU demandé mais indisponible, repli sur CPU : {_reason(exc)}")
        if self.session is None:
            self.session = self._cpu_session()

    def _cpu_session(self):
        return self.ort.InferenceSession(self.model_path, providers=[CPU])

    def _cuda_session(self, smi):
        try:
            rows = smi().strip().splitlines()
            free = int(rows[0].split(",")[1])
        except Exception as exc:
            raise RuntimeError(f"nvidia-smi illisible ({_reason(exc)})") from exc
        needed = self.config["minFreeVramMb"]
        if free < needed:
            raise RuntimeError(f"VRAM libre insuffisante ({free} Mio < {needed} Mio)")
        if CUDA not in self.ort.get_available_providers():
            raise RuntimeError(f"onnxruntime installé sans {CUDA} (paquet onnxruntime-gpu absent)")
        preload = getattr(self.ort, "preload_dlls", None)
        if preload:
            preload()  # bibliothèques CUDA et cuDNN installées par pip
        options = {
            "device_id": 0,
            "gpu_mem_limit": self.config["gpuMemLimitMb"] * 1024 * 1024,
            "arena_extend_strategy": "kSameAsRequested",
        }
        session = self.ort.InferenceSession(self.model_path, providers=[(CUDA, options), CPU])
        if session.get_providers()[0] != CUDA:
            raise RuntimeError("session CUDA refusée par ONNX Runtime (bibliothèques CUDA ou périphérique)")
        size = self.config["inputSize"]
        session.run(None, {"pixel_values": np.zeros((1, 3, size, size), dtype=np.float32)})
        return session

    def run(self, tensor):
        try:
            return self.session.run(None, {"pixel_values": tensor})
        except Exception as exc:
            if self.device != "cuda":
                raise
            self.log(f"erreur GPU pendant l'inférence, repli définitif sur CPU : {_reason(exc)}")
            self.session = None  # libère la mémoire de la carte
            self.device = "cpu"
            self.session = self._cpu_session()
            return self.session.run(None, {"pixel_values": tensor})


def _reason(exc: Exception) -> str:
    lines = str(exc).strip().splitlines()
    return (lines[0] if lines else type(exc).__name__)[:300]
