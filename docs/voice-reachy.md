# Lisa avec l'application Reachy voisine

Cette intégration Linux lance l'application Python de Reachy en processus voisin. Le banc du 9 novembre a exercé un serveur Realtime simulé et le moteur local `speech-to-speech` avec faster-whisper, Ollama et Pocket TTS.

`CODEBUDDY_VOICE_REACHY=true` sur `buddy server` active le lanceur. Sans cette valeur exacte, aucun import Python, processus ou profil Reachy n'est créé. Le serveur doit écouter sur `127.0.0.1`. `SIGTERM`, `SIGINT` via l'arrêt normal de Code Buddy, et `stopServer()` arrêtent l'enfant et retirent son profil temporaire. Le JSON utilisateur reste intact.

## Installation isolée

Depuis la racine du dépôt, choisir des chemins absolus distincts pour `REACHY_HOME`, `REACHY_VENV`, `REACHY_CACHE` et `REACHY_TMP`, puis les créer. Ne pas installer les dépendances interdites : une installation générique `pip install .` ou `uv sync` sans exclusions les réintroduirait depuis le verrou historique.

```sh
env HOME="$REACHY_HOME" TMPDIR="$REACHY_TMP" UV_CACHE_DIR="$REACHY_CACHE" \
  UV_PROJECT_ENVIRONMENT="$REACHY_VENV" \
  uv --no-config sync --project vendor/reachy-conversation --frozen --no-dev \
  --no-install-package reachy-mini-dances-library \
  --no-install-package reachy-mini-motor-controller --no-python-downloads
```

Le verrou amont est conservé octet pour octet. `--no-config` permet à uv 0.11.19 de consommer ce verrou sans reprendre l'exigence d'outil uv 0.13.4 du projet. Toutes les versions installées proviennent du verrou. Utiliser Python 3.11 ou 3.12 et les en-têtes de GObject Introspection et Cairo pour construire PyGObject. L'installation ne télécharge aucun modèle. Vérifier les imports avant de renseigner le chemin du Python dans le profil.

```sh
env HOME="$REACHY_HOME" TMPDIR="$REACHY_TMP" REACHY_MINI_SKIP_DOTENV=true \
  "$REACHY_VENV/bin/python" -B -c 'from reachy_mini_conversation_app.main import run'
```

## Configuration

`CODEBUDDY_VOICE_REACHY_CONFIG` désigne un JSON strict. Les chemins et les outils sont explicites, les clés inconnues refusées. Exemple à adapter aux nœuds créés par le banc :

```json
{
  "python": "/chemin/absolu/reachy-venv/bin/python",
  "stateDir": "/chemin/absolu/etat",
  "engine": "local",
  "audioMode": "virtual",
  "realtimeUrl": "ws://127.0.0.1:8765/v1/realtime",
  "inputNode": "cb-voice-bench-abcd-mic",
  "outputNode": "cb-voice-bench-abcd-out",
  "tools": ["list_directory", "view_file"],
  "transcriptionLanguage": "fr"
}
```

Conserver le chemin du Python **dans le venv**, sans résoudre son lien symbolique vers l'interpréteur système. `CODEBUDDY_VOICE_REACHY_URL` surcharge `realtimeUrl`. Le moteur local exige une URL `ws://127.0.0.1`. En mode audio `virtual`, renseigner deux nœuds `cb-voice-bench-*`. Les réglages Reachy `CODEBUDDY_VOICE_REACHY*` passent dans l'environnement du lanceur.

## Essayer la voix

Installer le venv Reachy et démarrer le moteur local comme indiqué ci-dessous. Adapter `python` au chemin absolu de l’interpréteur du venv et `stateDir` au dossier d’état choisi et faire correspondre le port de l'URL du profil à celui du moteur. Enregistrer le profil, affecter `REACHY_CONFIG` à son chemin absolu, choisir `"audioMode": "devices"` et renseigner les noms PipeWire de la source et de la sortie dans `inputNode` et `outputNode`. La commande `wpctl status -n` affiche les noms. Pour un premier échange, mettre un casque et poser une question simple à Lisa. Ajouter par exemple `list_directory` à `tools` pour lui demander de lister les fichiers du dossier où vous lancez Buddy. L'API d'outils authentifiée utilise le jeton dédié `CODEBUDDY_VOICE_REACHY_TOKEN` lorsqu'il est nécessaire.

```sh
CODEBUDDY_VOICE_REACHY=true CODEBUDDY_VOICE_REACHY_CONFIG="$REACHY_CONFIG" buddy server --host 127.0.0.1 --port 5799
```

Choisir un autre port libre si 5799 est occupé. Arrêter avec Ctrl+C. Depuis le dépôt, remplacer `buddy` par `node dist/index.js` après compilation.

### Choisir le moteur hébergé

Le mode `hosted` envoie l'audio, les instructions de conversation et les résultats des outils sélectionnés au service utilisé par la démo Reachy. Pour l'activer, définir `"engine": "hosted"` dans le profil ou ajouter `CODEBUDDY_VOICE_REACHY_ENGINE=hosted` à la commande. Fournir au préalable le jeton Hugging Face dédié dans l'environnement sous `CODEBUDDY_VOICE_REACHY_HF_TOKEN`. L'application demande une session au répartiteur de la démo, puis utilise sa destination Realtime sous TLS. Le moteur local reste le choix par défaut et peut être imposé avec `CODEBUDDY_VOICE_REACHY_ENGINE=local`.

Le profil `lisa` est construit à chaque lancement avec le `spokenPrompt` existant du gestionnaire de personnalités. La langue de session vient de `transcriptionLanguage` (`fr` par défaut ; `auto` existe pour un moteur qui refuserait toute langue explicite, mais Whisper détecte alors mal les phrases courtes : à éviter). Aucun clonage de voix. Le lanceur transmet seulement les variables système nécessaires, un HOME temporaire et, si fourni, `CODEBUDDY_VOICE_REACHY_TOKEN` (jeton dédié pour un serveur authentifié).

Le fichier d'outils mince `scripts/reachy/tools/code_buddy.py` expose **un outil par nom de la liste `tools`**, avec la description et le schéma lus au démarrage sur `GET /api/tools/<name>` ; un nom inconnu fait échouer le démarrage, un nom d'outil amont (`remember`, `dance`…) est refusé. L'appel passe par `/api/tools/<name>/execute`, confirmations à `false` : une opération nécessitant confirmation (`todo_update`, par exemple) est refusée par Code Buddy et le refus revient à la conversation. Ce lot ne fournit pas d'interface vocale de confirmation des écritures. Ne pas mettre dans `tools` d'outil d'exécution (`code_exec`, `patch`…) : l'API REST ne les marque pas tous comme « à confirmer ».

## Moteur local

`speech-to-speech` révision `327a8c19` (Apache-2.0) tourne dans **son propre venv**, sur `127.0.0.1`, lancé par `scripts/reachy/s2s_local.py` (`serve` seulement, hôte imposé à `127.0.0.1`). Ce lanceur ne modifie aucun fichier du moteur ; il corrige à l'exécution un seul point : avec Pocket TTS, le service amont refuse toute langue de session explicite, donc la mise à jour de session de l'application (instructions de Lisa **et outils**) était rejetée en entier. Il autorise exactement la langue du modèle chargé, comme l'amont le fait pour Phonon.

Le dépôt amont n'a pas de `uv.lock`. Préparer un Python 3.12 séparé et synchroniser les versions de `scripts/reachy/s2s-contraintes.lock`. Affecter `S2S_SOURCE` à la copie locale de l'amont et vérifier sa révision. Les poids restent dans leurs caches locaux.

```sh
test "$(git -C "$S2S_SOURCE" rev-parse HEAD)" = 327a8c190d4126f8f7e06287b1086078835a5a4a
env HOME="$S2S_HOME" TMPDIR="$REACHY_TMP" UV_CACHE_DIR="$REACHY_CACHE" \
  uv --no-config venv --python /usr/bin/python3.12 "$S2S_VENV"
env HOME="$S2S_HOME" TMPDIR="$REACHY_TMP" UV_CACHE_DIR="$REACHY_CACHE" \
  uv --no-config pip sync --python "$S2S_VENV/bin/python" \
  --extra-index-url https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match \
  scripts/reachy/s2s-contraintes.lock
"$S2S_VENV/bin/python" -I -c \
  'from pathlib import Path; import sys, sysconfig; Path(sysconfig.get_path("purelib"), "codebuddy-s2s.pth").write_text(str(Path(sys.argv[1]).resolve() / "src") + "\n")' "$S2S_SOURCE"
```

Commande du banc historique :

```sh
env HOME="$S2S_HOME" HF_HOME="$S2S_HOME/.cache/huggingface" TORCH_HOME="$S2S_HOME/.cache/torch" \
  "$S2S_VENV/bin/python" -I scripts/reachy/s2s_local.py serve --port 18765 \
  --stt faster-whisper --faster_whisper_stt_model_name small --faster_whisper_stt_device cpu \
  --faster_whisper_stt_compute_type int8 --faster_whisper_stt_gen_language fr \
  --llm_backend chat-completions --responses_api_base_url http://127.0.0.1:11434/v1 \
  --responses_api_api_key ollama --model_name qwen3:4b-instruct \
  --tts pocket --pocket_tts_language french_24l --pocket_tts_voice estelle --pocket_tts_device cpu \
  --no_smart_turn
```

Poids utilisés (environ 1,2 Go en tout, sous le budget de 2 Go) : faster-whisper small (MIT, 464 Mo, copié d'un cache local), Pocket TTS `french_24l` (CC-BY-4.0, 672 Mo) et la voix `estelle` (30 Mo), Silero VAD par `torch.hub` (MIT, 36 Mo avec le dépôt), données NLTK (22 Mo). Après le premier démarrage, `HF_HUB_OFFLINE=1` suffit. `qwen2.5:3b-instruct` n'appelle pas les outils et prétend avoir agi : utiliser `qwen3:4b-instruct` au minimum. Sur le même WAV répété, Whisper `small` a mal transcrit 3 essais sur 6 sur la machine de banc chargée ; `large-v3-turbo` (MIT, 1,6 Go, cache local) a transcrit 3 sur 3 mais avec 19 à 32 s de délai sous une charge moyenne de 51 : ni l'un ni l'autre n'est qualifié pour l'usage réel dans ces conditions. Smart Turn est coupé (pas de poids supplémentaire). Le VAD et le barge-in locaux de l'application restent désactivés : le VAD du moteur décide des tours.

Quand le cache Torch Hub ne contient pas le Silero historique, `CODEBUDDY_VOICE_REACHY_CACHED_VAD=true` demande au lanceur d'utiliser le modèle Silero ONNX fourni par faster-whisper, sans accès à Torch Hub. Fixer `HF_HUB_OFFLINE=1` et utiliser un chemin absolu de snapshot pour Whisper afin que l'essai utilise les poids présents localement.

Le lanceur conserve la valeur de `TORCHINDUCTOR_CACHE_DIR` fournie au démarrage ou utilise le sous-dossier `codebuddy-torchinductor` de `TMPDIR`. L'arbre source speech-to-speech peut ainsi rester en lecture seule.

### Essai sur une RTX

Dans la commande du moteur local, indiquer dans `--faster_whisper_stt_model_name` le chemin absolu du snapshot déjà en cache de `faster-whisper-large-v3-turbo`, remplacer `--faster_whisper_stt_device cpu` par `--faster_whisper_stt_device cuda` et choisir `--faster_whisper_stt_compute_type int8_float16`. CTranslate2 doit pouvoir charger cuBLAS 12 et cuDNN 9. Le synthétiseur Pocket reste sur CPU. Affecter `CUDA_VISIBLE_DEVICES` à l’UUID de la RTX et utiliser pour Ollama l’adresse locale de votre serveur compatible (suffixe `/v1`) avec un modèle qui figure déjà dans son inventaire. Cette configuration est à mesurer sur la carte.

## Recette reproductible

Les deux dossiers de sortie sous `REACHY_TMP` doivent être nouveaux.

```sh
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-policy-test.py
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-live-test.py \
  --python "$REACHY_VENV/bin/python" --sortie "$REACHY_TMP/reachy-recette-neuve"
```

Recette réelle, moteur local démarré à part :

```sh
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-local-engine-test.py \
  --python "$REACHY_VENV/bin/python" --sortie "$REACHY_TMP/reachy-moteur-local" \
  --realtime-url ws://127.0.0.1:18765/v1/realtime --entree demande.wav \
  --phrase "Lisa, quels fichiers y a-t-il dans le dossier courant ?" \
  --tools list_directory view_file --temoin "Texte de la note"
"$S2S_VENV/bin/python" -I tests/sensory/reachy-s2s-wrapper-test.py
```

Un relais WebSocket transparent horodate les événements Realtime (transcription, appel d'outil, résultat Code Buddy, audio) sans les modifier ; `evenements.json`, `resultat.json` et `sortie-enregistree.wav` restent dans la sortie. La réussite exige un résultat Code Buddy `success: true` (ou, avec `--attendu confirmation`, un refus faute de confirmation) suivi d'un son sur le moniteur. Vérifier chaque WAV d'entrée avec Whisper avant usage : certaines voix Pocket prononcent le français à l'anglaise. Le cwd du serveur est isolé dans la sortie ; un fichier `*.txt` y serait masqué par le `.gitignore` du dépôt.

La recette simulée crée et retire ses deux `pw-loopback`, injecte un WAV français via `pw-play`, vérifie sa réception par l'application, fournit une transcription **simulée**, fait appeler le vrai outil Code Buddy, synthétise une réponse de contrôle avec espeak-ng et enregistre le moniteur via `pw-record`. Le JSON conserve les liens du graphe, les horodatages monotones, le résultat de l'outil et le nettoyage. Les fichiers audio sont artificiels. Les délais n'incluent aucun vrai ASR/LLM et ne sont pas une comparaison de fluidité avec Lisa.

Sources : [application Apache-2.0](https://github.com/pollen-robotics/reachy_mini_conversation_app), [speech-to-speech](https://github.com/huggingface/speech-to-speech), [Pocket TTS sans clonage](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning), [faster-whisper small](https://huggingface.co/Systran/faster-whisper-small).
