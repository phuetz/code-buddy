# Contrat STT/TTS local (étape 2)

Activation explicite : `CODEBUDDY_VOICE_CONTRACT=true`. Sans cette valeur exacte,
les façades continuent leur chemin historique, sans charger le nouveau service.
Ce drapeau est indépendant de `CODEBUDDY_VOICE_CONVERSATION` : il ne modifie ni
les détecteurs, ni les prompts, ni les dix WAV/oracles du profil conversation.

Le service commun est `src/voice/speech-service.ts`. Les adaptateurs sont dans
`speech-adapters.ts`. Le résident (profil conversation et boucle historique),
la commande `voice`, l'outil TTS, `speak`, `/tts`, la dictée enhanced, la façade
voice-code, les notes Telegram/mobile et les deux bridges codec Cowork y passent.
Les captures et interfaces restent propres à chaque surface. Les anciennes
classes sans consommateur opérationnel restent hors de ce chantier.

| Réglage commun | Défaut opt-in |
|---|---|
| `CODEBUDDY_SPEECH_ENGINE` | `faster-whisper` (`auto` choisit aussi Whisper) |
| `CODEBUDDY_SPEECH_PYTHON` | `python3` installé, sans installation automatique |
| `CODEBUDDY_SPEECH_MODEL` | `small`, poids locaux uniquement |
| `CODEBUDDY_SPEECH_LANG` | `fr` |
| `CODEBUDDY_PARAKEET_MODEL_DIR` | requis pour Parakeet transducer int8 |
| `CODEBUDDY_TTS_ENGINE` | `pocket` |
| `CODEBUDDY_PIPER_BIN` / `CODEBUDDY_TTS_PIPER_MODEL` | `piper` / modèle `.onnx` local |
| `CODEBUDDY_TTS_VOICE` | autre chemin possible pour le modèle Piper |
| `CODEBUDDY_POCKET_BIN` | un CLI `pocket-tts` déjà installé |
| `CODEBUDDY_POCKET_VOICE` / `CODEBUDDY_POCKET_LANG` | `estelle` / `french` |
| `CODEBUDDY_VOICEBOX_*` | configuration du renderer Voicebox existant |
| `CODEBUDDY_SPEECH_STT_BUDGET_MS` | 15000 ms |
| `CODEBUDDY_SPEECH_TTS_BUDGET_MS` | 10000 ms |

Les réglages historiques propres aux anciennes façades ne changent pas ces
défauts communs. Dans cette version, l'option `voice` du contrat désigne un
modèle Piper ; les presets Pocket et profils Voicebox se règlent par leurs
variables dédiées. Aucun modèle ou preset n'est téléchargé automatiquement.

Le STT essaie le moteur choisi puis l'autre adaptateur. Le TTS suit
Voicebox → Pocket → Piper, Pocket → Piper, ou Piper seul. Aucun autre moteur
n'est ajouté. Un moteur non supporté (dont ElevenLabs ou Kyutai) est refusé
explicitement dans ce mode. La préparation STT vérifie un décodage et applique
le même repli. Parakeet convertit les notes compressées en PCM16 sous le même
budget ; Whisper publie ses segments et sa langue, Parakeet `multilingual`.

Un budget monotone unique couvre l'attente du worker, le démarrage à froid,
les replis et l'encodage du fichier. L'expiration et l'annulation terminent
l'opération ; elles ne déclenchent pas un nouveau budget. `renderFile()` partage
le contexte et la liste des tentatives entre synthèse et encodage ; il émet un
seul diagnostic terminal, en conservant les causes déjà acquises. Le prévol résident
garde son plafond existant de 120 s et ses vérifications de modèle et de voix.

Les résultats portent `requested`, `engine`, `attempts` et `elapsedMs`.
Le journal `[speech-contract]` publie le moteur effectif et les statuts, sans
texte, chemins de voix ni stderr fournisseur. Les erreurs `SpeechError` portent
`code`, `operation` et `attempts` (causes accessibles au demandeur) :
`INVALID_REQUEST`, `ALL_ENGINES_FAILED`, `DEADLINE_EXCEEDED`, `CANCELLED`,
`OUTPUT_FAILED`. Les façades qui émettaient un événement d'erreur ou un journal
continuent à le faire avec cette erreur commune. Les signatures qui rendent
seulement un chemin gardent cette signature ; la sélection est dans le journal.
Les disponibilités synchrones historiques signalent, sous le drapeau, que la
façade peut tenter cette chaîne commune. Elles ne prouvent ni l'installation
ni la préparation d'un moteur : seul le résultat effectif, ou son erreur
structurée, le fait. Aucun appel ne retourne une transcription ou un fichier
factice pour compenser un moteur absent.

La synthèse est entièrement terminée avant de remettre l'audio au lecteur.
Le streaming natif et les caches de segments de la boucle résidente sont
suspendus sous ce drapeau. Un échec de lecture ne relance pas un synthétiseur.
La publication d'un fichier est atomique et refuse d'écraser un fichier existant.
L'annulation tue les processus appartenant à l'opération. `close()` arrête les
workers persistants ; les outils de banc doivent l'appeler dans `finally`.

Banc sans microphone et sans lecteur (poids et voix locaux explicitement fixés) :

```sh
CODEBUDDY_VOICE_CONTRACT=true node --import tsx \
  scripts/voice-contract/verify-files.ts INPUT-PIPER.wav RESULT.json
```

Ce banc rend les échecs et replis explicites. Un résultat avec `engine: piper`
ne qualifie pas Pocket ou Voicebox. Le banc de dix tours de l'étape 1 reste
`scripts/voice-conversation/verify.py`, inchangé.
