# Lisa : profil conversation résidente (étape 1)

Le lancement reste `buddy server` + `buddy-vision/ear.py`. Le profil minimal est
activé uniquement par **`CODEBUDDY_VOICE_CONVERSATION=true` dans les deux processus**.
Sans cette variable, le chemin historique reste utilisé. Cowork et PWA ne changent pas.

Le profil n'utilise ni outils ni initiatives autonomes. Il conserve en mémoire les
10 derniers échanges. Le plafond de sortie du modèle est de 1024 tokens,
y compris ses éventuels tokens de raisonnement ; la consigne parlée reste une ou
deux phrases. Le fournisseur du modèle vient de la configuration existante
(`CODEBUDDY_PEER_PROVIDER` / `CODEBUDDY_PEER_MODEL`, ou détection habituelle).
Le STT est faster-whisper résident, CPU int8, quatre threads ; il charge le modèle
et consomme un décodage avant de se déclarer prêt. La configuration de recette
utilise large-v3 complet, en CPU int8 (poids locaux de 3,09 Go). Small reste
configurable, mais n’est pas qualifié sur les WAV figés : « dix » y a été
transcrit de façon phonétique et a donné une réponse fausse. Le modèle de
conversation doit aussi rendre une réponse non vide pendant le
prévol, sans phrase prononcée ni ajout à l’historique. Le chargement à froid
est ainsi compris dans le budget global de démarrage. Piper est réellement
vérifié au prévol. Une erreur produit `unavailable`, jamais `ready`. Le serveur HTTP peut
rester disponible même si la conversation est indisponible : surveiller le journal
`[conversation]`, pas seulement `/api/health`.

Le jeton sensoriel reste obligatoire. Les blocs PCM16 mono 16 kHz sont transportés
par le bridge local existant ; une seule oreille possède la session. Les séquences
dupliquées sont ignorées, un trou de capture arrête la conversation avec diagnostic.
Le Rust `live-audio` historique ne fournit pas ces blocs : pour ce profil, lancer
l'oreille Python ci-dessous.

## Lancement résident

À lancer par l'opérateur dans un environnement où l'usage du micro et du son est
autorisé. Ne pas exécuter cette recette acoustique pendant un banc fichier.
Les chemins de modèles doivent désigner des fichiers locaux déjà installés.
Le Python de l'oreille nécessite `websocket-client`, celui du STT `faster-whisper`.
Ils peuvent être distincts.

```sh
export CODEBUDDY_VOICE_CONVERSATION=true
export CODEBUDDY_SENSORY=true
export CODEBUDDY_SENSORY_TOKEN='<jeton local choisi par l’opérateur>'
export BUDDY_SENSE_TOKEN="$CODEBUDDY_SENSORY_TOKEN"
export CODEBUDDY_SPEECH_PYTHON='/chemin/venv-stt/bin/python'
export CODEBUDDY_SPEECH_MODEL='/chemin/faster-whisper-large-v3'
export CODEBUDDY_TTS_VOICE='/chemin/fr_FR-tom-medium.onnx'
export CODEBUDDY_PIPER_BIN='/chemin/piper'
# Exemple de modèle local distant, à adapter à votre serveur :
export OLLAMA_HOST='http://serveur-ollama:11434'
export CODEBUDDY_PEER_PROVIDER=ollama
export CODEBUDDY_PEER_MODEL='qwen3.8:27b'
export CODEBUDDY_OLLAMA_REASONING_EFFORT=medium
export CODEBUDDY_MAX_CONTEXT=8192 # instance de conversation, historique court
node dist/cli-boot.js server --host 127.0.0.1 --port 3000
# Dans un deuxième terminal, avec les mêmes variables :
/chemin/venv-oreille/bin/python -B buddy-vision/ear.py
```

Attendre `[conversation] ready`, puis « Je suis prête. » après un calme réellement
observé. Les phrases fixes passent par la banque Lisa **en lecture seule**,
avec copie jetable ; tout manque passe directement à Piper. Aucun endpoint
ElevenLabs n'est appelé par ce profil. La langue STT est `fr` par défaut,
`CODEBUDDY_SPEECH_LANG` peut la fixer autrement ; aucune qualité multilingue n'est
certifiée par cette étape.

**Arrêt manuel : Ctrl+C dans le terminal de l'oreille** envoie `conversation_stop`,
annule le modèle, le STT et le lecteur, puis ferme la capture. Ctrl+C dans celui du
serveur ferme également la session. Relancer le serveur et l'oreille pour une
nouvelle session après un arrêt ou un trou de capture. Sans AEC vérifié,
l'interruption acoustique automatique et la réponse pendant la lecture ne sont
pas promises : l'écho et sa queue sont exclus de l'admission ; la capture reste ouverte.

## Contrat et délais

Port des détecteurs purs de `buddy-conversation`, commit `87b8646607` :
blocs de 100 ms, médiane de cinq blocs plafonnée à 600, seuil `max(3 × bruit, 300)`,
calibrage rejoué, pré-roll 300 ms, inspection des 2,5 s de calme de clôture, minimum 0,2 s, clôture après
2,5 s de silence et plafond 90 s. L'attente et les clics sont bornés à 105 s ;
le calme avant chaque sortie est revérifié après préparation et acquisition de la
bouche (2 s, aucun tour encore ouvert, capture fraîche de moins de 300 ms).
Un plafond n'est pas transcrit comme une phrase complète : il provoque une relance.
Le filtre Whisper traite chaque segment pour conserver son voisin sain.
La détection d’entrée conserve le RMS de 100 ms du contrat commun. Pour prolonger
un tour ouvert et invalider le calme, le profil vérifie aussi le RMS des cinq
sous-fenêtres de 20 ms au même seuil : une syllabe faible ne doit pas disparaître
par dilution dans un bloc de 100 ms. C’est une adaptation prudente du port TS.

Comme dans le module commun, une parole modérée présente dans **tous** les blocs
de calibrage peut être confondue avec le bruit. Le plafond garantit la récupération
d'une parole précoce suffisamment forte, pas la séparation universelle voix/bruit.

| Variable | Défaut | Effet |
|---|---:|---|
| `CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS` | 120000 | Budget global prévol STT + modèle + Piper ; arrêt si expiré |
| `CODEBUDDY_CONVERSATION_STT_TIMEOUT_MS` | 15000 | Une échéance couvrant attente ready et décodage, sans relance one-shot |
| `CODEBUDDY_CONVERSATION_THINK_TIMEOUT_MS` | 45000 | Budget d'une réponse du modèle, sans changement implicite de fournisseur |
| `CODEBUDDY_CONVERSATION_TTS_TIMEOUT_MS` | 10000 | Budget de rendu Piper |
| `CODEBUDDY_CONVERSATION_OUTPUT_DIR` | absent | Si défini, sortie uniquement en WAV, avec durée de lecture conservée |
| `CODEBUDDY_CONVERSATION_TRACE_DIR` | absent | Conservation explicite des WAV remis au STT ; désactivée normalement |

Les journaux ordinaires contiennent temps et tailles, sans transcription.
`CODEBUDDY_SPEECH_LOG_TRANSCRIPTS=true` est un diagnostic explicite ; il est activé
uniquement pour les phrases synthétiques du banc. Une réponse vide du modèle est retentée une seule fois dans le même budget
de 45 s ; aucun nouveau tour utilisateur ni changement de fournisseur. Une panne STT demande
« Je reformule. Peux-tu me le redire ? », une seule fois pour ce tour.

## Banc synthétique sans périphériques

Compiler d'abord les paquets locaux et l'application :

```sh
npm run build --workspace @phuetz/companion-core
npm run build
HOME=/dossier/qa/home lm-resizer exec -- python3 scripts/voice-conversation/verify.py \
  --root /dossier/qa/banc-nouveau \
  --python /chemin/venv-stt/bin/python \
  --ear-python /chemin/venv-oreille/bin/python \
  --whisper-model /chemin/faster-whisper-large-v3 \
  --voice /chemin/fr_FR-tom-medium.onnx --piper /chemin/piper \
  --model qwen3.8:27b --reasoning-effort medium
```

`--root` doit être nouveau. Les WAV Piper et leurs SHA-256 sont figés dans son
manifest. `--fixtures /dossier/qa/banc-précédent` réutilise ces mêmes octets.
Le harnais lance la CLI compilée et la vraie oreille. Seul `arecord` est remplacé
par un flux synthétique continu ; les commandes de lecture matérielle sont bloquées,
la sortie va dans `output/`. Chaque réponse est réinjectée comme écho dans la capture.
Le vrai STT, le vrai modèle et Piper tournent. Les dix réponses et leurs WAV captés
sont contrôlés ; une réussite exige des réponses correctes, aucune perte, aucune
troncature du signal utile et aucun onzième tour. Tous les processus lancés sont
arrêtés par le harnais, y compris en échec.

Le résultat se trouve dans `result.json`, les phrases et empreintes dans
`manifest.json`, les traces exactes dans `server.log`, `ear.log`, `capture.jsonl`
et `echo.jsonl`. Le temps de rendu/lecture ne constitue pas une mesure humaine
d'intelligibilité ni une recette de l'écho de la pièce.

## Recette à préparer avec l’opérateur

Créneau prévu : environ cinq minutes, après autorisation du micro et du son par
l’opérateur. Lancer les deux commandes résidentes ci-dessus. Dire successivement :
« Lisa, combien font deux [pause d'une seconde] plus deux ? », « Lisa, peux-tu me
proposer de continuer ? », puis « oui » bref. Faire une pause de 1,8 s au milieu
d'une autre question, puis rester silencieux dix secondes. Vérifier une réponse
par question, aucun mot final perdu et aucune auto-réponse. Terminer par Ctrl+C
pendant une réponse et vérifier l'arrêt. Noter les latences et le ressenti.
**Cette recette parlée n'est pas exécutée par l'agent.**

La fenêtre de calme est déjà acquise pour décider la fin du tour. Tous les
échantillons non nuls du PCM acquis sont conservés, y compris ceux de faible RMS
et ceux sous 300. Pour une fin par calme, seuls les zéros numériques aux bords
sont normalisés à 300 ms avant et 200 ms après le signal. Ce remplissage fixe
évite que le calage des paquets change le décodage de Whisper. Le pré-roll sonore
capturé reste intact ; aucune attente réelle n’est ajoutée. Le bruit non nul de
la fenêtre acquise reste entier. Le plafond de durée ne reçoit pas ce remplissage.
Le contrôle d’intégrité du banc reste celui des échantillons |x| > 300.
Vérification exhaustive sans modèle ni périphérique :

```sh
./node_modules/.bin/tsx scripts/voice-conversation/check-capture-phases.ts /dossier/qa/banc-précédent/manifest.json
```

Elle balaie les 1600 décalages d’échantillon possibles dans un bloc de 100 ms
pour chacun des dix WAV figés. Elle exige aussi des PCM normalisés identiques
au signal non nul complet du WAV source, avec les marges fixes ; la seule
présence des échantillons supérieurs à 300 ne suffit plus. Le banc borne
explicitement le contexte modèle à 8192 jetons. Les oracles non numériques du banc jugent des
phrases complètes attendues ; une autre paraphrase peut être refusée et doit
alors être relue, sans élargir automatiquement l’oracle à une sous-chaîne.
