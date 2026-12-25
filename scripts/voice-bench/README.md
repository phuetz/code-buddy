# Banc vocal français — corpus et rejeu logiciel

## Diagnostic court par étape (dix phrases)

`dialogue-stages.ts` génère dix phrases françaises avec espeak, les convertit en
WAV PCM16 mono 16 kHz, puis les envoie à `wireSpeechReaction` (vrai STT configuré),
`makeVoiceReply` et `streamCompanionReply` (vrai client fournisseur). Le flux modèle
est collecté en une réponse avant une unique synthèse par cas : c'est le chemin
**bloquant**, pas le pipeline de phrases du service. La synthèse est ElevenLabs
déjà configuré, sans repli, ou espeak local explicitement nommé. Dix tentatives de
synthèse au maximum par exécution ; ne pas relancer ElevenLabs si le budget du
lot a déjà été consommé. Chaque texte TTS est ramené à une ligne de 180 caractères.

Le HOME doit être un dossier `home` sous `_qa`. Les modèles, binaires STT et
fournisseurs sont fournis par l'opérateur ; aucune configuration personnelle ni
clé n'est lue automatiquement par le script. Aucun modèle n'est installé ni
serveur de fournisseur démarré. Le banc démarre uniquement un démon PipeWire
privé et temporaire, puis attend sa fermeture avant de rendre la main.
Pour Faster-Whisper, passer un modèle local existant ; le
mode hors ligne est imposé. Pour sherpa-rs, définir aussi le chemin du binaire,
du modèle et des bibliothèques requis par son installation.

```sh
HOME="$QA_HOME" \
CODEBUDDY_SPEECH_ENGINE=sherpa-rs \
CODEBUDDY_SPEECH_STT_BIN="$EXISTING_STT_BIN" \
CODEBUDDY_PARAKEET_MODEL_DIR="$EXISTING_STT_MODEL" \
CODEBUDDY_SPEECH_LANG=fr CODEBUDDY_SPEECH_WORKER=true \
CODEBUDDY_SPEECH_WORKER_READY_TIMEOUT_MS=60000 \
CODEBUDDY_SENSORY_SPEAK_MODEL="$EXISTING_VOICE_MODEL" \
CODEBUDDY_SENSORY_SPEAK_BASE_URL="$EXISTING_VOICE_BASE_URL" \
node --import tsx scripts/voice-bench/dialogue-stages.ts \
  --output "$NEW_RUN_DIR" --tts espeak --audio private-pipewire
```

`--tts elevenlabs` utilise `ELEVENLABS_API_KEY`, `CODEBUDDY_TTS_VOICE` et le modèle
déjà configurés dans l'environnement. Ne jamais mettre une clé dans une commande,
un rapport ou le dépôt. Le mode espeak ne mesure pas le coût d'ElevenLabs.

Le délai de disponibilité STT vaut 60 s par défaut ; un réglage explicite plus
court reste possible pour un test d'échec. Le hook `onSpeechError` du banc prend
en charge chaque échec sans parler, arrête les cas suivants et donne un code de
sortie 1. Il ne laisse jamais le handler de récupération par défaut lancer Pocket.
Les modes hors ligne Hugging Face, uv et pip sont aussi imposés. Le test
`dialogue-bench-isolation.test.ts` injecte un timeout réel du worker, piège les
lanceurs `uvx`/Pocket/pip et vérifie l'absence de tentative et de cache créé.

Le repère de fin de phrase est virtuel : le fichier est déjà disponible, puis
420 ms d'endpoint sont injectées avant son décodage. Le dernier échantillon
dépassant 50/32768 est conservé dans les métadonnées du corpus. Ni le microphone,
ni le VAD Rust, ni Smart Turn, ni l'AEC ne sont exécutés par ce diagnostic court.
Le premier cas inclut l'initialisation ; les neuf suivants sont chauds.

Sorties : `config.json`, `events.jsonl`, `results.json`, `summary.json`, `work/`.
Les percentiles p90 utilisent le rang supérieur ; la médiane moyenne les deux
valeurs centrales. Les échecs et observations manquantes restent comptés.
Trois frontières sont distinctes : `firstDeltaToPcmReadyMs` est relevé à la fin
du synthétiseur après lecture et validation du WAV non silencieux ;
`firstDeltaToPlayerCallMs` à l'entrée du lecteur ; `firstDeltaToSoundMs` à la
réception du premier échantillon dépassant 50/32768 sur le moniteur privé.
Le premier delta est relevé directement sur l'horloge monotone dans le callback
du fournisseur. Les timestamps par tour permettent de recalculer chaque délai.

Le mode par défaut `--audio private-pipewire` exige les outils déjà installés
`pipewire`, `pw-record`, `pw-play`, `pw-link`, `pw-dump`. Il crée un socket dans un
répertoire 0700 du run, utilise uniquement les modules natifs et un null sink
avec moniteur, sans gestionnaire de session ni module ALSA/Pulse/DBus. Les clients
ont un remote explicite et aucun autoconnect ; les deux liens sont créés dans ce
graphe privé. `adapter.auto-port-config` fournit les ports sans WirePlumber.
Aucun périphérique, serveur audio ou session de l'utilisateur n'est utilisé.
Le chemin du run doit rester assez court pour le socket Unix (<104 octets avec
son nom) : un chemin trop long échoue, sans repli vers le serveur de l'utilisateur.

Les callbacks `onPlaybackObserved('software_loopback')` viennent des données de
`pw-record`, pas du buffer soumis au player. `audio/graph.json` prouve la
composition du graphe et `audio/lifecycle.json` sa fermeture (PIDs propres,
capture et codes de sortie). Le script attend tous ses enfants et supprime le
socket ; il ne laisse aucune tâche de fond. La latence du transport et des blocs
de 10 ms reste incluse. C'est un premier son **sur moniteur logiciel**, pas au DAC.
Les tests réels vérifient aussi qu'un fichier silencieux ne produit aucune
attestation et que tous les enfants sont fermés.

`--audio none` conserve un diagnostic sans lecture ; sa métrique sonore reste
alors absente. Ce mode ne valide pas les trois étapes de la mission.

`history-summary.py --logs EXISTING_LOG_DIR --turns EXISTING_VOICE_TURNS_JSONL
--output NEW_JSON` agrège en lecture seule les journaux de l'hôte. Il ne copie
aucune phrase, retire les doublons timestamp/message et les sentinelles `-1`,
et conserve pour chaque métrique son effectif et sa plage de dates. Les cohortes
`response` et `voice_phase` ne peuvent pas être jointes par tour : les anciennes
lignes ne portent pas d'identifiant. Les fichiers de perceptions contenant des
fixtures de test doivent être exclus de toute statistique dite « réelle ».

### Frontières ajoutées au journal opt-in

Sous `CODEBUDDY_VOICE_LATENCY=true` avec `CODEBUDDY_VOICE_LATENCY_JSONL` absolu,
les événements ont désormais une date `wallTime` en plus de `atMs` monotone.
`capture_final` conserve uniquement `captureMs`, `endpointMs`, `decodeMs` et
`turnDetectionMs` reçus du captureur : ce sont des durées, jamais des horloges
reconstruites entre processus. Les nouvelles frontières sont `stt_start`,
`text_ready` (texte normalisé puis texte admis au répondeur), `reply_start`,
`llm_prompt_ready`, `llm_generation_complete`, `llm_review_complete`, `tts_start`,
`tts_end` (WAV bloquant, succès/échec), `reply_end`. Le premier `text_ready` sert
au diagnostic STT ; le second marque l'entrée du répondeur après la décision.
En lecture progressive, `tts_segment_ready` garde sa sémantique d'acceptation
du premier PCM par le lecteur, séparée de `playback_observed`.
Le chemin progressif utilise une paire **distincte** `tts_stream_start` /
`tts_stream_end` : elle encadre l'appel combinant synthèse et lecture, pas une
synthèse WAV pure. Le `finally` termine la paire en cas de succès, repli,
exception ou annulation ; `ok` est faux dans ces trois derniers cas.

Les cache hits peuvent sauter la synthèse : leur disponibilité reste visible à
`tts_segment_ready`. Le journal, le player et les sorties métier restent inchangés
quand l'option est absente ou fausse. Aucun texte, URL de fournisseur, chemin de
WAV ou message d'erreur n'est ajouté au journal de latence.

## Périmètre mesuré

`replay.ts` exécute réellement Faster-Whisper, `wireSpeechReaction`, `makeVoiceReply`, un modèle Ollama, espeak et la consommation des 200 premières ms de PCM par ffmpeg. La catégorie ACT utilise `makeAgentReply` en permission `plan` (lecture seule) ; aucun succès d'action n'est déduit de la réponse du modèle. `--act-mode llm-only` permet un diagnostic sans agent, explicitement identifié dans `config.json`.

**Ce mode ne prouve aucune sortie audible.** L'option obligatoire `--pcm-consumer` matérialise cette limite. Le retour du lecteur est `false`, et aucune observation `playback_observed` n'est fabriquée. Les métriques `firstAudioMs` historiques de l'application restent des délais à l'appel du lecteur ; le rapport de ce banc ne les emploie pas comme preuve sonore.

Les limites acoustiques viennent du manifeste synthétique : le rejeu attend en temps réel le dernier échantillon de chaque segment puis 420 ms avant de lancer le vrai STT. Il ne fait pas tourner le VAD Rust, Smart Turn, le microphone ou l'AEC. Les cas de recouvrement utilisent **la piste humaine isolée**. Leur traitement n'est donc pas un test d'interruption pendant une vraie réponse. Les deux WAV de contrôle sont générés, mais ne font pas partie des 30 tours du rejeu réduit. Ces limites empêchent de déclarer ce banc comme validation complète de la chaîne en service.

## Générer le corpus

Prérequis : Python 3, `espeak-ng` et `ffmpeg`.

```sh
python3 scripts/voice-bench/generate-corpus.py /chemin/vers/nouveau-corpus
```

Le dossier doit être inexistant. Le générateur produit 30 WAV PCM16 mono, 16 kHz : 15 conversation et 15 ACT, dont six pauses, trois recouvrements et deux cas bruités. Les contrôles distincts contiennent l'assistant seul et du bruit seul. Voix synthétiques `fr+f3` et `fr+m3`, sans enregistrement personnel ni clonage.

Les segments sont rognés au seuil absolu de 50 avant insertion des pauses. Le manifeste JSONL contient les repères en échantillons et millisecondes, jamais les phrases. Ce sont des limites de signal seuillé, pas des annotations phonétiques. Le mix et les deux pistes isolées de chaque recouvrement sont conservés. Silence initial et final : au moins 1,5 s autour des pistes. Bruit pseudo-aléatoire à graine fixe ; stabilité non garantie entre versions d'espeak/ffmpeg.

## Rejouer

Dépendances Node du dépôt et Python avec Faster-Whisper nécessaires. Sur l'environnement vérifié, Faster-Whisper 1.2.1 fonctionne avec PyAV 16.1.0 ; PyAV 19.0.2 échoue dans `decode_audio` sur `metadata_errors`. Installer toute dépendance supplémentaire dans le dossier QA, jamais dans un environnement partagé.

Définir `BENCH_PYTHON`, `BENCH_MODEL_DIR`, `BENCH_OLLAMA`, `BENCH_MODEL` et `BENCH_CORPUS` vers les installations autorisées. Les modèles lourds doivent tourner sur l'hôte autorisé pour les bancs, pas sur le poste partagé.

```sh
mkdir -p "$PWD/_qa/voice-bench/home"
HOME="$PWD/_qa/voice-bench/home" \
CODEBUDDY_SPEECH_PYTHON="$BENCH_PYTHON" \
CODEBUDDY_SPEECH_MODEL="$BENCH_MODEL_DIR" \
CODEBUDDY_SPEECH_WORKER=true \
OLLAMA_HOST="$BENCH_OLLAMA" GROK_MODEL="$BENCH_MODEL" \
node --import tsx scripts/voice-bench/replay.ts \
  --corpus "$BENCH_CORPUS" --output "$PWD/_qa/voice-bench/run-1" \
  --pcm-consumer --passes 3 --limit 30
python3 scripts/voice-bench/summarize.py "$PWD/_qa/voice-bench/run-1"
```

Le répertoire du run doit être nouveau. Sorties : `config.json`, `events.jsonl`, `results.json`, puis `summary.json` (créé sans écrasement). Les fichiers `work/` sont temporaires et contiennent aussi les perceptions de phrases artificielles du logiciel ; ne pas les confondre avec le journal de latence sans texte. Un `--start 16 --limit 1 --passes 1` isole un cas ACT.

Les modèles et la base Ollama sont explicitement fixés pour les deux routes. Le STT et la conversation sont préchauffés hors mesure ; l'initialisation ACT reste incluse. L'ordre avant/après alterne entre passages. Avant : maintien historique 900 ms. Après : cible totale 900 ms moins l'endpoint annoncé et protection de continuation. Ces options sont déjà présentes dans le produit ; le banc ne les active que pour ses propres écouteurs. Un watchdog interrompt un tour modèle après 45 s ; ces cas restent dans les échecs. L'agent et le worker STT sont fermés à la fin, puis le CLI termine ses singletons de maintenance.

## Horloge et lecture des résultats

`CODEBUDDY_VOICE_LATENCY=true` et `CODEBUDDY_VOICE_LATENCY_JSONL=/chemin/absolu.jsonl` activent un journal append-only 0600, plafonné à 32 Mio. Aucun texte dicté, contenu de réponse ou message d'erreur n'est sérialisé. Les valeurs `atMs` viennent de `performance.now()` dans le même processus ; les PID doivent coïncider. Désactivé, aucun fichier n'est ouvert. Le dossier parent doit exister ; liens symboliques et fichiers spéciaux sont refusés.

Événements : début humain, début pendant lecture, référence de fin de segment, endpoint du banc, STT final, admission d'un tour (`turn_released`), premier delta modèle, disponibilité TTS, demande de lecture. Un lecteur capable d'attester la sortie peut appeler `onPlaybackObserved('software_loopback'|'device')` ; les lecteurs historiques n'offrent pas cette attestation. `pcm_consumed` appartient exclusivement au banc réduit. `playback_end` indique la fin de la fonction du lecteur, pas le dernier échantillon au DAC.

Le calcul utilise la dernière référence du cas et le premier événement de chaque étape, sauf le STT final (dernier final). Une latence négative conserve une réponse prématurée dans le résultat ; elle n'est jamais ramenée à zéro. Les p50/p95 sont les rangs supérieurs dans les observations disponibles, avec `n` et `missing`. Les échecs restent dans le dénominateur de leur cohorte. `retained` signifie : une seule réponse, tous les segments STT non vides assemblés sans perte et aucune réponse commencée avant la fin de référence. Ce n'est pas une mesure WER, de pertinence ou de réussite d'action. À 45 cas par catégorie/version, le p95 repose sur le 43e rang et reste fragile.

Aucun code Reachy n'est incorporé par ces scripts.

### Limite du premier delta ACT

Le collecteur ACT peut émettre un avertissement `content` avant tout texte du fournisseur, puis ne transmettre la réponse qu'après un contrôle sémantique. Ces événements d'affichage ne servent pas de TTFT. Le lot 2 instrumente séparément `act_provider_first_delta` à la réception du premier delta texte brut dans l'exécuteur ; la synthèse emploie désormais cet événement pour ACT. Le calcul exclut explicitement, en les comptant, les anciens événements ACT mal nommés `llm_first_delta` de l'enregistrement `79fd2750d5`. Les traces brutes sont conservées intactes. La route conversation mesure bien le premier delta du flux HTTP utilisé par le banc.

Les observations du lecteur portent désormais `isContent`, distinguant un acquiescement d'attente du contenu de réponse. `tts_segment_ready` désigne la disponibilité à l'entrée du lecteur ; une synthèse effectuée en avance dans une file peut être prête plus tôt. Les lecteurs sans moniteur ne fournissent pas cette attestation. Le lot 2 ajoute l'observation du moniteur virtuel au banc, et hors banc un moniteur explicitement configuré et réservé à Lisa (`CODEBUDDY_VOICE_PLAYBACK_MONITOR`, avec LOCAL_PRESENCE).

Le résumé publie aussi `observed_by_boundary` : premiers acquiescement et contenu observés depuis la dernière référence humaine, et arrêt observé après reprise humaine, séparément pour `software_loopback` et `device`. Il donne p50, p90, p95, maximum, effectif et nombre de mesures absentes par groupe. Chaque interruption compte comme une tentative : l'arrêt doit porter le même `turnId` et précéder la prochaine interruption de ce tour ; sans identifiant, elle reste manquante. Un cas sans interruption n'entre pas dans ce dénominateur. Les variantes peuvent être déclarées dans `config.json` par `variants` ; en son absence, `before` et `after` restent les valeurs historiques. `audible_latency_measured` signale au moins une réponse ou un acquiescement mesuré à la frontière `device` avec sa référence, sans attester tous les cas. Une demande de lecture ou le retour du lecteur ne prouve pas le son ni son arrêt. L'arrêt exige un événement `playback_stopped_observed` émis par un observateur de la frontière. Le banc `dialogue-stages.ts` enregistre ce rappel après 100 ms de silence observé par son moniteur PipeWire privé à 16 kHz ; cette fenêtre ajoute un délai à la mesure et ne prouve pas le DAC. Une cellule absente reste donc absente, jamais estimée à partir de `playback_end`.

`common-harness.ts` reçoit des pilotes et une liste commune d'identifiants synthétiques, alterne leur ordre et écrit des métriques sans texte. Chaque pilote doit signaler une référence de fin adaptée au corpus, les sons effectivement observés et les interruptions ; un pilote ayant rendu la main n'a plus le droit d'émettre des événements. `voice-common-harness.test.ts` exerce deux pilotes sur le même petit jeu de cas avec PipeWire privé. Il injecte la fin d'entrée, la réponse et la synthèse : ses chiffres ne mesurent pas le micro, le STT ou un modèle réel. Le noyau expérimental `realtime-controller.ts` et son backend mémoire ne sont pas encore raccordés au chemin vocal ni activables en production ; cette preuve ne remplace pas un essai complet du contrôleur.

## Banc hôte PipeWire, sans bruit dans la maison

`banc-hote-pipewire.py` crée deux null sinks et un microphone virtuel issu du moniteur d'entrée, sans changer les périphériques par défaut. `host-instance.ts` compose les vraies fonctions de Lisa (pont sensoriel, STT, décision, ACT en plan, voix et lecteur) dans un HOME QA vierge ; le daemon Rust capture **uniquement** ce faux micro avec sélection AEC automatique désactivée. Les ports HTTP et WebSocket sont libres, sur 127.0.0.1 et >5700. Aucun service systemd ni caméra n'est utilisé. Le début du corpus attend à la fois la connexion du pont et la ligne de capture du faux micro, puis deux secondes de calibration. Smart Turn est désactivé dans cette instance pour isoler l'endpoint 420 ms.

Les commandes de modules suivent la [documentation PipeWire](https://pipewire.pages.freedesktop.org/pipewire/page_pulse_module_remap_source.html) et la [documentation PulseAudio](https://wiki.freedesktop.org/www/Software/PulseAudio/Documentation/User/Modules/). Aucun code de ces projets n'est incorporé.

Les enfants reçoivent `PULSE_PROP=node.dont-fallback=true node.dont-reconnect=true node.dont-move=true` : la disparition d'une cible virtuelle doit arrêter le flux, pas le déplacer vers un périphérique réel. Ce mécanisme combine les [propriétés de flux PulseAudio](https://wiki.freedesktop.org/www/Software/PulseAudio/FAQ/) et la [politique de liaison WirePlumber](https://pipewire.pages.freedesktop.org/wireplumber/policies/linking.html). Son respect par l'hôte reste à vérifier lors de la qualification ; aucun réglage global n'est modifié.

Prérequis hôte : `pactl`, `paplay`, `parec`, ffmpeg, espeak-ng, dépendances Node et un buddy-sense compilé avec live-audio + stt, ses bibliothèques et les poids Parakeet. L'outil n'installe rien. Ne pas passer --help au vieux binaire buddy-sense : il ignore cet argument et démarre les organes ; le banc le lance avec environnement explicitement isolé.

```sh
python3 scripts/voice-bench/banc-hote-pipewire.py --a-blanc \
  --corpus "$VOICE_BENCH_CORPUS" \
  --sortie "$VOICE_BENCH_OUTPUT" \
  --sense-bin "$VOICE_BENCH_SENSE_BIN" \
  --sense-lib-dir "$VOICE_BENCH_SENSE_LIB_DIR" \
  --model-dir "$VOICE_BENCH_MODEL_DIR" \
  --ollama "$OLLAMA_HOST"
```

Renseigner ces variables avec les chemins locaux du corpus, des binaires et des poids, un nouveau dossier de sortie sous `_qa`, et le serveur Ollama choisi. Retirer seulement `--a-blanc` pour le run réel ; le dossier de sortie doit être nouveau. 180 observations, PCM des moniteurs et JSON d'événements séparés. Premier signal réellement capturé sur le moniteur, seuil absolu 50/32768 ; timestamp de réception de blocs de 10 ms, dont l'incertitude de transport/buffering reste à calibrer. Ce n'est ni le lancement du player, ni une mesure au DAC. Node `hrtime.bigint` et Python `monotonic_ns` partagent CLOCK_MONOTONIC sur Linux.

Les deux moteurs LLM ont des prompts de banc bornés ; TTS espeak synthétique, aucune voix clonée. Les recouvrements restent le mélange artificiel du corpus : **pas une qualification de l'AEC de la pièce ni du barge-in pendant la voix réelle de Lisa**. La sortie virtuelle ne retourne pas acoustiquement au micro. Les réglages sont comparés ensemble ; pour attribuer un gain individuel, ne varier qu'un drapeau à la fois dans un run dédié. Le nettoyage inverse décharge uniquement les IDs de modules créés ; SIGINT/SIGTERM et exceptions passent par finally. SIGKILL/arrêt machine ne peuvent garantir un finally Python.

## Variantes lot 2

- `--single-endpoint` : compare la base historique et l'endpoint unique (autres réglages inchangés).
- `--endpoint-both --act-short` : conserve l'endpoint corrigé dans les deux variantes et active ACT court seulement après. Les 36 cas de pause sont ainsi réévalués avec la correction. Le consommateur PCM renvoie toujours `false` : une absence de périphérique ne doit jamais rejouer l'action ACT.

Le champ `singleEndpointBoth` du config est prioritaire sur les anciens libellés `holdBefore/holdAfter` des premières traces du lot 2 ; ces libellés ont ensuite été corrigés. Les mesures de candidat, écoute immédiate et purge sont des tests déterministes, pas des gains acoustiques. Un renderer externe doit interpréter `avatar.listening`, `avatar.audio.clock` et `purge:true` sur l'interruption ; le consommateur de référence les prend en charge, aucune animation physique n'est attestée par ce banc.

### Reprise : frontières de cas et référence temporelle

Le banc hôte démarre une instance et une capture neuves pour chacun des 180 cas, puis ferme tous leurs flux avant le cas suivant. Cela inclut le démarrage STT à froid ; les chiffres ne représentent donc pas une conversation chaude en production. Les nœuds virtuels seuls sont réutilisés. Le captureur Rust reçoit seul `CODEBUDDY_SENSORY_REPAIR=true` pour rendre les finals vides observables ; le processus Lisa de test ne reçoit pas ce réglage.

Pendant l’injection, le harnais scrute les compteurs starts/finals et réponses. Il attend la fin du fichier, tous les segments attendus et deux secondes de stabilité. Huit secondes stables sans réponse active mais sans capture complète donnent `incomplete_capture`, jamais une réussite ; une réponse active reste bornée à 55 secondes. Tout cas incomplet est exclu des percentiles et compté séparément. L’instance est détruite même dans ce cas, empêchant une livraison tardive au cas suivant.

Pour les recouvrements, seul `human_reference_file` est injecté (AEC désactivé). La fin de parole provient de `last_phoneme_ms` du corpus, ancrée sur le premier signal observé du fichier injecté ; le bruit de fond final ne déplace plus cette référence. La sortie conserve le premier signal effectivement reçu sur le moniteur. Ce sont des horodatages de réception avec une incertitude de buffering, pas des mesures au DAC.
