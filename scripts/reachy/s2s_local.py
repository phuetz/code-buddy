"""Lance le moteur speech-to-speech amont (révision 327a8c19) sans modifier ses fichiers.

Une seule adaptation, à l'exécution : avec Pocket TTS, le service amont part d'un
ensemble de langues de session vide, si bien qu'il refuse TOUTE langue explicite
(« fr » compris) et rejette alors la mise à jour de session entière : instructions
et outils de l'application Reachy sont perdus. On autorise exactement la langue du
modèle chargé, comme l'amont le fait déjà pour Phonon. Rien d'autre ne change.

Garde : écoute 127.0.0.1 exclusivement ; pas de mode `local` (client audio réel).
"""
import os
import sys
from tempfile import gettempdir
from unittest.mock import patch

_torch_cache = os.environ.get("TORCHINDUCTOR_CACHE_DIR") or os.path.join(gettempdir(), "codebuddy-torchinductor")
from speech_to_speech import s2s_pipeline
from speech_to_speech.cli import main
from speech_to_speech.TTS.pocket_tts_handler import PocketTTSHandler

# L'amont remplace le cache à l'import par un chemin dans son arbre source.
os.environ["TORCHINDUCTOR_CACHE_DIR"] = _torch_cache


def _pocket_session_languages(unit):
    pocket = any(isinstance(handler, PocketTTSHandler) for handler in unit.handlers)
    capabilities = getattr(unit.service, "tts_language_capabilities", None)
    languages = getattr(capabilities, "languages", None)
    if pocket and languages and unit.service.tts_supported_languages == set():
        unit.service.tts_supported_languages = set(languages)
    return unit


def _guard(argv):
    if not argv or argv[0] != "serve":
        raise SystemExit("s2s_local : seule la commande serve est autorisée")
    for index, value in enumerate(argv):
        host = value.split("=", 1)[1] if value.startswith("--host=") else (
            argv[index + 1] if value == "--host" and index + 1 < len(argv) else None)
        if host is not None and host != "127.0.0.1":
            raise SystemExit("s2s_local : écoute 127.0.0.1 exclusivement")
    if "--host" not in argv and not any(value.startswith("--host=") for value in argv):
        argv += ["--host", "127.0.0.1"]
    return argv


class _CachedSilero:
    """Adapte le Silero ONNX fourni par faster-whisper au VAD streaming amont."""

    def __init__(self):
        import numpy as np
        from faster_whisper.vad import get_vad_model

        self.np = np
        self.session = get_vad_model().session
        self.reset_states()

    def reset_states(self):
        self.h = self.np.zeros((1, 1, 128), dtype="float32")
        self.c = self.np.zeros_like(self.h)
        self.context = self.np.zeros((1, 64), dtype="float32")

    def __call__(self, chunk, rate):
        sample = chunk.detach().cpu().numpy().reshape(1, -1)
        if rate != 16000 or sample.shape[1] != 512:
            raise ValueError("Silero ONNX attend des blocs de 512 échantillons à 16 kHz")
        audio = self.np.concatenate((self.context, sample), axis=1)
        probability, self.h, self.c = self.session.run(None, {"input": audio, "h": self.h, "c": self.c})
        self.context = sample[:, -64:].copy()
        return probability


def _build_with_cached_vad(build, *args, **kwargs):
    import torch

    load = torch.hub.load

    def load_model(repo, model, *args, **kwargs):
        if repo == "snakers4/silero-vad:master" and model == "silero_vad":
            return _CachedSilero(), None
        return load(repo, model, *args, **kwargs)

    with patch.object(torch.hub, "load", load_model):
        return build(*args, **kwargs)


if __name__ == "__main__":
    sys.argv[1:] = _guard(sys.argv[1:])
    original = s2s_pipeline._build_pipeline_unit

    def build_unit(*args, **kwargs):
        if os.getenv("CODEBUDDY_VOICE_REACHY_CACHED_VAD") == "true":
            return _pocket_session_languages(_build_with_cached_vad(original, *args, **kwargs))
        return _pocket_session_languages(original(*args, **kwargs))

    s2s_pipeline._build_pipeline_unit = build_unit
    main()
