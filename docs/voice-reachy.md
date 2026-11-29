# Lisa avec l'application Reachy voisine

Cette intégration Linux reste expérimentale et opt-in. Elle lance l'application Python amont ; aucune boucle vocale n'a été portée en TypeScript. Deux chemins sont validés sur banc virtuel : un Realtime **simulé**, et depuis le 9/11 le **moteur local réel** `speech-to-speech` (ASR faster-whisper, LLM Ollama, TTS Pocket français), sans robot et sans audio hors de la machine. Aucune activation en production.

`CODEBUDDY_VOICE_REACHY=true` sur `buddy server` active le lanceur. Sans cette valeur exacte, aucun import Python, processus ou profil Reachy n'est créé. Le serveur doit écouter sur `127.0.0.1`. `SIGTERM`, `SIGINT` via l'arrêt normal de Code Buddy, et `stopServer()` arrêtent l'enfant et retirent son profil temporaire. Le JSON utilisateur reste intact.

## Installation isolée

Depuis la racine du dépôt, choisir des chemins absolus sous `/data` pour `REACHY_HOME`, `REACHY_VENV`, `REACHY_CACHE` et `REACHY_TMP`, puis les créer. Ne pas installer les dépendances interdites : une installation générique `pip install .` ou `uv sync` sans exclusions les réintroduirait depuis le verrou historique.

```sh
env HOME="$REACHY_HOME" TMPDIR="$REACHY_TMP" UV_CACHE_DIR="$REACHY_CACHE" \
  UV_PROJECT_ENVIRONMENT="$REACHY_VENV" \
  uv --no-config sync --project vendor/reachy-conversation --frozen --no-dev \
  --no-install-package reachy-mini-dances-library \
  --no-install-package reachy-mini-motor-controller --no-python-downloads
```

Le verrou amont est conservé octet pour octet. `--no-config` permet à uv 0.11.19 de consommer ce verrou sans reprendre l'exigence d'outil uv 0.13.4 du projet. Toutes les versions installées proviennent du verrou. Python 3.11, GObject Introspection et Cairo sont requis par le SDK même sans robot. Sur le banc, les en-têtes Ubuntu manquants ont été extraits sous `_qa`, puis PyGObject 3.46.0 compilé dans le venv ; aucun paquet système n'a été installé. L'installation ne télécharge aucun modèle.

## Configuration

`CODEBUDDY_VOICE_REACHY_CONFIG` désigne un JSON strict. Les chemins et les outils sont explicites, les clés inconnues refusées. Exemple à adapter aux nœuds créés par le banc :

```json
{
  "python": "/opt/codebuddy-voice/venv/bin/python",
  "stateDir": "/var/lib/codebuddy-voice",
  "realtimeUrl": "ws://127.0.0.1:8765/v1/realtime",
  "inputNode": "cb-voice-bench-abcd-mic",
  "outputNode": "cb-voice-bench-abcd-out",
  "tools": ["list_directory", "view_file"],
  "transcriptionLanguage": "fr"
}
```

Conserver le chemin du Python **dans le venv**, sans résoudre son lien symbolique vers l'interpréteur système. `CODEBUDDY_VOICE_REACHY_URL` surcharge `realtimeUrl`, avec la même validation. Le mode hébergé `deployed`, les URL hors `ws://127.0.0.1`, la caméra, les danses et les émotions sont bloqués. Les cibles audio sont actuellement limitées aux nœuds virtuels `cb-voice-bench-*` : pas d'accès au matériel dans ce lot.

Le profil `lisa` est construit à chaque lancement avec le `spokenPrompt` existant du gestionnaire de personnalités. La langue de session vient de `transcriptionLanguage` (`fr` par défaut ; `auto` existe pour un moteur qui refuserait toute langue explicite, mais Whisper détecte alors mal les phrases courtes : à éviter). Aucun clonage de voix. Le lanceur transmet seulement les variables système nécessaires, un HOME temporaire et, si fourni, `CODEBUDDY_VOICE_REACHY_TOKEN` (jeton dédié pour un serveur authentifié).

Le fichier d'outils mince `scripts/reachy/tools/code_buddy.py` expose **un outil par nom de la liste `tools`**, avec la description et le schéma lus au démarrage sur `GET /api/tools/<name>` ; un nom inconnu fait échouer le démarrage, un nom d'outil amont (`remember`, `dance`…) est refusé. L'appel passe par `/api/tools/<name>/execute`, confirmations à `false` : une opération nécessitant confirmation (`todo_update`, par exemple) est refusée par Code Buddy et le refus revient à la conversation. Ce lot ne fournit pas d'interface vocale de confirmation des écritures. Ne pas mettre dans `tools` d'outil d'exécution (`code_exec`, `patch`…) : l'API REST ne les marque pas tous comme « à confirmer ».

## Moteur local

`speech-to-speech` révision `327a8c19` (Apache-2.0) tourne dans **son propre venv**, sur `127.0.0.1`, lancé par `scripts/reachy/s2s_local.py` (`serve` seulement, hôte imposé à `127.0.0.1`). Ce lanceur ne modifie aucun fichier du moteur ; il corrige à l'exécution un seul point : avec Pocket TTS, le service amont refuse toute langue de session explicite, donc la mise à jour de session de l'application (instructions de Lisa **et outils**) était rejetée en entier. Il autorise exactement la langue du modèle chargé, comme l'amont le fait pour Phonon.

Le dépôt amont n'a pas de `uv.lock` : les dépendances sont installées à la main (torch 2.11.0+cpu, faster-whisper, pocket-tts ; ni Parakeet ni Qwen3-TTS, inutiles ici) et figées dans `scripts/reachy/s2s-contraintes.lock` (à passer en `-c` à `uv pip install`). Commande du banc :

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

Poids utilisés (environ 1,2 Go en tout, sous le budget de 2 Go) : faster-whisper small (MIT, 464 Mo, copié d'un cache local), Pocket TTS `french_24l` (CC-BY-4.0, 672 Mo) et la voix `estelle` (30 Mo), Silero VAD par `torch.hub` (MIT, 36 Mo avec le dépôt), données NLTK (22 Mo). Après le premier démarrage, `HF_HUB_OFFLINE=1` suffit. `qwen2.5:3b-instruct` n'appelle pas les outils et prétend avoir agi : utiliser `qwen3:4b-instruct` au minimum. Sur le même WAV répété, Whisper `small` a mal transcrit 3 essais sur 6 sur la machine de banc chargée ; `large-v3-turbo` (MIT, 1,6 Go, cache local) a transcrit 3 sur 3 mais avec 19 à 32 s de délai sous une charge moyenne de 51 : ni l'un ni l'autre n'est qualifié pour l'usage réel sur cette machine partagée. Smart Turn est coupé (pas de poids supplémentaire). Le VAD et le barge-in locaux de l'application restent désactivés : le VAD du moteur décide des tours.

## Recette reproductible

```sh
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-policy-test.py
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-live-test.py \
  --python "$REACHY_VENV/bin/python" --sortie "$PWD/_qa/reachy-recette-neuve"
```

Recette réelle, moteur local démarré à part :

```sh
env HOME="$REACHY_HOME" "$REACHY_VENV/bin/python" tests/sensory/reachy-local-engine-test.py \
  --python "$REACHY_VENV/bin/python" --sortie "$PWD/_qa/reachy-moteur-local" \
  --realtime-url ws://127.0.0.1:18765/v1/realtime --entree demande.wav \
  --phrase "Lisa, quels fichiers y a-t-il dans le dossier courant ?" \
  --tools list_directory view_file --temoin "Texte de la note"
"$S2S_VENV/bin/python" -I tests/sensory/reachy-s2s-wrapper-test.py
```

Un relais WebSocket transparent horodate les événements Realtime (transcription, appel d'outil, résultat Code Buddy, audio) sans les modifier ; `evenements.json`, `resultat.json` et `sortie-enregistree.wav` restent dans la sortie. La réussite exige un résultat Code Buddy `success: true` (ou, avec `--attendu confirmation`, un refus faute de confirmation) suivi d'un son sur le moniteur. Vérifier chaque WAV d'entrée avec Whisper avant usage : certaines voix Pocket prononcent le français à l'anglaise. Le cwd du serveur est isolé dans la sortie ; un fichier `*.txt` y serait masqué par le `.gitignore` du dépôt.

La recette simulée crée et retire ses deux `pw-loopback`, injecte un WAV français via `pw-play`, vérifie sa réception par l'application, fournit une transcription **simulée**, fait appeler le vrai outil Code Buddy, synthétise une réponse de contrôle avec espeak-ng et enregistre le moniteur via `pw-record`. Le JSON conserve les liens du graphe, les horodatages monotones, le résultat de l'outil et le nettoyage. Les fichiers audio sont artificiels. Les délais n'incluent aucun vrai ASR/LLM et ne sont pas une comparaison de fluidité avec Lisa.

Sources : [application Apache-2.0](https://github.com/pollen-robotics/reachy_mini_conversation_app), [speech-to-speech](https://github.com/huggingface/speech-to-speech), [Pocket TTS sans clonage](https://huggingface.co/kyutai/pocket-tts-without-voice-cloning), [faster-whisper small](https://huggingface.co/Systran/faster-whisper-small).
