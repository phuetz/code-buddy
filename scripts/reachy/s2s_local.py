"""Lance le moteur speech-to-speech amont (révision 327a8c19) sans modifier ses fichiers.

Une seule adaptation, à l'exécution : avec Pocket TTS, le service amont part d'un
ensemble de langues de session vide, si bien qu'il refuse TOUTE langue explicite
(« fr » compris) et rejette alors la mise à jour de session entière : instructions
et outils de l'application Reachy sont perdus. On autorise exactement la langue du
modèle chargé, comme l'amont le fait déjà pour Phonon. Rien d'autre ne change.

Garde : écoute 127.0.0.1 exclusivement ; pas de mode `local` (client audio réel).
"""
import sys

from speech_to_speech import s2s_pipeline
from speech_to_speech.cli import main
from speech_to_speech.TTS.pocket_tts_handler import PocketTTSHandler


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


if __name__ == "__main__":
    sys.argv[1:] = _guard(sys.argv[1:])
    original = s2s_pipeline._build_pipeline_unit
    s2s_pipeline._build_pipeline_unit = lambda *args, **kwargs: _pocket_session_languages(original(*args, **kwargs))
    main()
