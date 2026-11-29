# Lisa et Reachy Mini : architecture du dialogue temps réel

Étude du 16 novembre 2026, sur Code Buddy `8775cea9939f6f30e22b172326523d97ac19989b`. Lecture seule des implémentations ; aucune mesure audio réalisée ici. Le lot `cb-lisa-latence-dialogue-16nov` possède la mesure de Lisa. Les objectifs ci-dessous sont des critères futurs, pas des résultats acquis.

## Décision proposée

Introduire un fournisseur de conversation audio `realtime`, opt-in, avec une session persistante, capture et lecture simultanées, annulation corrélée et historique limité à ce qui a été entendu. Commencer par un backend hébergé comme témoin, puis comparer speech-to-speech local et hybride sur le même harnais. Ne pas réécrire le raisonnement général de Code Buddy pour accélérer la conversation.

Lisa possède déjà le streaming de sortie et l'interruption : le problème n'est donc pas simplement « ajouter du streaming ». La différence architecturale plausible est la continuité de l'écoute, la décision de fin de tour et la coordination des buffers. Cette explication est une inférence à partir du code, pas l'attribution mesurée du retard signalé pendant la démonstration.

## Sources et licences vérifiées

| Source | Version / emplacement vérifié | Conclusion pour ce chantier |
|---|---|---|
| Reachy conversation app | [LICENSE Apache-2.0](https://github.com/pollen-robotics/reachy_mini_conversation_app/blob/e90192559149d6281d782c1c4aed39bb7d84bdef/LICENSE), commit `e90192559149d6281d782c1c4aed39bb7d84bdef` | Permissive ; une reprise ultérieure exige conservation licence, attributions/NOTICE et signalement des modifications. Aucun code importé ici. |
| speech-to-speech, moteur Hugging Voice | [LICENSE Apache-2.0](https://github.com/huggingface/speech-to-speech/blob/d1dc31deab44510188ffcd7edfc87203ed9077fb/LICENSE), tête consultée `d1dc31deab44510188ffcd7edfc87203ed9077fb` | Permissive pour le code du dépôt ; ne constitue pas une licence globale des poids et dépendances. |
| Présentation Pollen | [« One backend, fully open »](https://pollen-robotics.com/reachy-mini/blog/open-realtime-voice/) | Article du 15 juillet 2026 : Hugging Voice est alors le seul backend supporté. Compatible OpenAI Realtime ne veut pas dire modèle OpenAI. |
| Installation locale | [« Reachy Mini goes fully local », Quick start et opinionated defaults](https://huggingface.co/blog/local-reachy-mini-conversation) | Article du 27 mai : Silero, Parakeet-TDT 0.6B v3, Gemma 4 via llama.cpp, Qwen3-TTS. Ne pas confondre cette recette avec les défauts du paquet actuel. |
| Détail Hugging Voice | [article rendu](https://huggingface.co/spaces/HuggingFaceM4/hugging-voice), [texte de l'article](https://huggingface.co/spaces/HuggingFaceM4/hugging-voice/blob/main/app/src/content/article.mdx) | Source des métriques publiées et du fonctionnement spéculatif, pas un benchmark de notre matériel. |

Le dépôt contient déjà `vendor/reachy-conversation` ; son `UPSTREAM.json` pointe sur la même tête distante vérifiée par l'API GitHub. Cette étude n'a ni ajouté ni modifié ce vendor. Pour les poids, valider les licences de chaque révision sélectionnée avant livraison : le README speech-to-speech signale notamment des poids OmniVoice et Phonon non commerciaux. Ils ne sont pas recommandés ici. Une licence inconnue ou non permissive interdit toute reprise de code dans ce lot ; seules les idées d'architecture sont retenues. Sources : [README, sections OmniVoice et Phonon](https://github.com/huggingface/speech-to-speech/blob/d1dc31deab44510188ffcd7edfc87203ed9077fb/README.md).

## Comment Reachy est construit

### Transport et consommation de l'audio

Dans [huggingface_realtime.py](https://github.com/pollen-robotics/reachy_mini_conversation_app/blob/e90192559149d6281d782c1c4aed39bb7d84bdef/src/reachy_mini_conversation_app/huggingface_realtime.py), `_get_session_config` (lignes 372–390) configure `server_vad`, `interrupt_response=true` et PCM natif. La mention `gpt-4o-transcribe` dans ce schéma n'est pas une preuve que le serveur Hugging Voice exécute ce modèle : la cascade est interchangeable.

`receive` (1150–1188) envoie les trames micro PCM mono encodées en base64 par `input_audio_buffer.append`, sans attendre un WAV final. La boucle reçoit `response.output_audio.delta`, décode le PCM et l'ajoute à `output_queue` (1033–1053). Ce sont deux flux concurrents dans une connexion persistante. Le temps journalisé à la première trame reçue part du transcript utilisateur : ce n'est pas une mesure acoustique dernier phonème → haut-parleur.

`input_audio_buffer.speech_started` appelle `_interrupt_playback` (924–931). Cette méthode (283–315) baisse le gain, marque les réponses obsolètes, peut envoyer `response.cancel` pour une interruption locale explicite, et purge la queue. Les deltas tardifs portant un identifiant rejeté ne sont plus joués. Sur interruption serveur, l'annulation de génération revient au serveur.

Le VAD local Silero ne garantit pas à lui seul le duplex : dans `receive` (1190–1220), il abaisse le gain à 25 % pendant une candidature ; l'arrêt attend la confirmation serveur. Le [README Reachy, Local barge-in](https://github.com/pollen-robotics/reachy_mini_conversation_app/blob/e90192559149d6281d782c1c4aed39bb7d84bdef/README.md) indique une lecture cadencée par blocs de 20 ms, un retour du gain après 64 ms de silence, et qualifie encore l'écho, le bruit moteur et la latence audible d'expérimentaux à tester sur robot. Ne pas attribuer une AEC démontrée à ce seul client.

### Cascade et décision du tour

L'article Hugging Voice décrit Silero-v5 sur trames 32 ms, STT Parakeet progressif toutes les 0,5 s, puis LLM et TTS. La fin provisoire lance STT/LLM en spéculation ; une reprise de parole invalide la génération. Une fenêtre de réouverture de 1 s retient la sortie. Le fournisseur rapide présenté est Gemma 4 31B sur Cerebras via le routeur HF. Le découpage permet de chevaucher le travail ; il ne rend pas toutes les étapes instantanées. L'annulation propage un numéro de génération à travers LLM, TTS et queues : les résultats anciens sont jetés. [Article, sections protocole, latence et barge-in](https://huggingface.co/spaces/HuggingFaceM4/hugging-voice/blob/main/app/src/content/article.mdx).

### Annuler n'est pas tronquer

Le protocole OpenAI distingue l'arrêt de génération (`response.cancel`), l'arrêt du son déjà en queue et la correction d'historique (`conversation.item.truncate`, durée réellement jouée `audio_end_ms`). En WebSocket, le client gère les deux derniers ; il ne doit pas attendre `response.done` pour couper. WebRTC/SIP permettent au serveur de gérer le buffer et la troncature. [Documentation officielle, Interruption and Truncation](https://developers.openai.com/api/docs/guides/realtime-conversations#interruption-and-truncation).

L'article Hugging Voice indiquait la troncature non implémentée. Le [README speech-to-speech actuel, Realtime mode](https://github.com/huggingface/speech-to-speech/blob/d1dc31deab44510188ffcd7edfc87203ed9077fb/README.md) la liste maintenant dans le sous-ensemble supporté, sans promettre toute l'API. La recherche `truncate` ne trouve aucun envoi dans le client Reachy vendored étudié. Il faut donc tester séparément la capacité du serveur et son utilisation par notre client. Copier le client ne prouverait pas une mémoire fidèle à ce qui a été entendu.

## Comparaison avec Lisa, étape par étape

Références locales à la base indiquée en tête ; les numéros désignent le début du passage. Le profil de la démonstration n'a pas été inspecté.

| Étape | Reachy / Hugging Voice | Lisa dans cette base | Attente ou conséquence |
|---|---|---|---|
| Capture | Trames vers une session Realtime persistante ; `receive:1150` | `src/sensory/speech-reaction.ts:1566,2806` traite des segments WAV ; `src/voice/speech-recognition.ts:67` concatène son buffer à `stopListening` | Le chemin segmenté attend la clôture de capture avant sa transcription finale. Ce n'est pas une preuve que toutes les entrées Lisa passent par la même classe. |
| Fin de tour | VAD serveur ; spéculation décrite ci-dessus | `src/sensory/voice-turn-taking.ts:11` : cible 350 ms pour tour complet, 900 ms pour suspendu, sous opt-in heuristique ; `speech-reaction.ts:2710` soustrait le silence déjà attendu | Ne pas additionner deux fois les 900 ms. La pause syntaxique peut dominer le budget. |
| STT | Transcriptions progressives et finale | `speech-reaction.ts:1102,1133,1566` : workers chauds faster-whisper/Parakeet et service partagé selon moteur ; résultat attendu avant `onHeard` (`2330`) | Un worker persistant évite le rechargement, pas l'attente du segment. |
| Raisonnement | Texte LLM en flux, modèle interchangeable | `src/sensory/voice-loop.ts:2185,3525,4108` : `chatStream`, choix du stream, délégation au générateur de réponse | Lisa a déjà du streaming ; le contexte, la route et la première sortie sûre restent à mesurer. |
| Premier texte prononçable | Premier lot de texte vers TTS | `src/sensory/voice-stream.ts:209` : `SentenceAssembler`, attente de frontière sûre ; `voice-loop.ts:4098` libère un préfixe accepté | Tokens reçus ≠ phrase prononçable ; sanitisation nécessaire, à conserver. |
| Synthèse | TTS incrémental selon backend | `voice-stream.ts:336,391` : synthèse/lecture concurrentes par phrases, voie native `streamSpeak` ; `voice-loop.ts:4204` prébuffer audio sur route distante | Ni tout-bloquant, ni flux PCM universel. Le fallback peut repasser par WAV. |
| Talk Mode | Le client consomme de l'audio | `src/talk-mode/index.ts:1` expose un module TTS ; `tts-manager.ts:339,438,484` synthèse, queue et présynthèse | Ce module n'est pas une session duplex de conversation. |
| Écho | VAD/ducking Reachy ; AEC dépend du chemin audio | `src/sensory/voice-activity.ts:20,65` : garde et queue d'écho de 1 200 ms, AEC digne de confiance seulement sur opt-in explicite | Sans AEC vérifiée, relâcher cette garde peut faire parler Lisa avec elle-même. |
| Interruption | Détection serveur, purge, rejet des deltas obsolètes | `speech-reaction.ts:202,463` filtre les reprises explicites (« Lisa », stop…) ; `voice-loop.ts:3495,4580` annule LLM/lecture par AbortController corrélé | Interruption existante, mais déclenchement différent d'une reprise humaine quelconque. |
| Mémoire après coupure | Troncature à vérifier client + serveur | `voice-loop.ts:4218,4420` mémorise le numéro de phrase interrompue et évite d'affirmer tout avoir dit | À faire évoluer vers échantillons réellement consommés, sans prétendre à un alignement mot/audio parfait. |

La politique hybride n'est pas entièrement nouvelle : `src/voice/two-speed-voice.ts:1,25` route déjà, sous opt-in, les segments courts vers un renderer local et les longs vers ElevenLabs. Elle concerne le TTS ; elle n'établit pas une boucle complète VAD/STT/LLM locale.

## Trois options possibles

### A. Realtime hébergé : clé API distincte à prévoir

La [documentation WebSocket officielle](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime) décrit une connexion serveur authentifiée par clé API. Le [parcours Sign in with ChatGPT, Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) documente les requêtes éligibles sur Responses. Il ne documente pas un droit Realtime audio pour notre OAuth ChatGPT. Conclusion opérationnelle : **ne pas compter sur cet OAuth pour Realtime** ; prévoir une clé de projet OpenAI avec facturation API. Aucun compte ni jeton réel n'a été testé ici. Cela ne signifie pas qu'aucune évolution future du produit ne pourra l'autoriser.

Prix affichés lors de la consultation, USD par million de tokens :

| Modèle | Audio entrant / sortant / cache | Texte entrant / sortant / cache |
|---|---|---|
| `gpt-realtime-2.1` | 32 / 64 / 0,40 | 4 / 24 / 0,40 |
| `gpt-realtime-2.1-mini` | 10 / 20 / 0,30 | 0,60 / 2,40 / 0,06 |

Source : [Pricing, Realtime & Audio](https://developers.openai.com/api/docs/pricing#realtime--audio). Le coût d'une séance dépend des tokens audio, texte et contexte réinjecté ; ces tarifs ne donnent pas directement un forfait par heure. Prévoir plafond de coût, journal d'usage et durée maximale, configurables. Aucun coût individuel ni accès au modèle n'est validé par cette lecture.

### B. Local sur RTX 5070 Ti 16 Go

| Configuration / donnée publiée | Chiffre | Ce qu'on peut en déduire |
|---|---|---|
| Paquet actuel, quickstart NVIDIA, Qwen3.5-4B via Transformers | Budget conseillé 24 Go VRAM | Le défaut ne rentre pas dans le budget conseillé de la carte 16 Go. |
| Recette actuelle llama.cpp + modèle quantifié, modèles de parole par défaut | Budget conseillé 16 Go NVIDIA, dont environ 8 Go pour la parole | Candidat documenté, sans marge garantie pour le contexte, les autres services ou les pilotes. |
| Hugging Voice déployé, STT | 30 ms p50 / 45 ms p95 | Mesure publiée, matériel différent/non validé ici. |
| Hugging Voice déployé, première sortie TTS | 130 ms p50 / 150 ms p95 | Ne comprend pas toute la conversation ni la sortie physique. |
| Hugging Voice déployé, fin de parole détectée → première sortie audio | 1,13 s p50 / 1,19 s p95 | N'établit ni 800 ms, ni le p90 local sur 5070 Ti. |

Sources : [README, Quickstart et Combining with llama.cpp](https://github.com/huggingface/speech-to-speech/blob/d1dc31deab44510188ffcd7edfc87203ed9077fb/README.md), [article Hugging Voice, budget de latence](https://huggingface.co/spaces/HuggingFaceM4/hugging-voice/blob/main/app/src/content/article.mdx). Les chiffres de production incluent une fenêtre de réouverture d'une seconde ; la réduire peut provoquer des réponses pendant une pause humaine.

Je recommande le banc local quantifié, puis le mode parole locale + LLM distant si la mémoire ou la qualité française est insuffisante. Rien n'a été chargé sur GPU. Avant lancement : vérifier pilote, compatibilité CUDA/PyTorch de la carte, versions épinglées, VRAM au repos et au pic, contexte maximal, fonctionnement simultané STT/TTS. Le README annonce une roue Qwen3-TTS Linux CUDA 12.8/Ubuntu 24.04 ; ce n'est pas une certification de notre installation. Tout LLM local >8 Go pendant les essais doit être exécuté sur la machine de calcul autorisée par le protocole du banc, sans charger la machine de travail.

Pour l'écho, le [guide AEC du paquet](https://github.com/huggingface/speech-to-speech/blob/d1dc31deab44510188ffcd7edfc87203ed9077fb/docs/echo-cancellation.md) décrit AEC3 via `pywebrtc-audio`, option désactivée par défaut, processus audio séparé, taux émission/réception identiques. Il ne corrige pas la dérive de deux périphériques distincts et peut atténuer la voix humaine. Ce client AEC n'est pas automatiquement le chemin audio du robot ni celui de Lisa.

### C. Hybride recommandé comme cible de production conditionnelle

Oreille, AEC, VAD, lecture et arrêt restent locaux. Un petit modèle conversationnel local peut gérer tours courts et demandes de clarification ; ChatGPT ou Claude reçoit les demandes longues via l'adaptateur texte existant. Cette proposition exige encore une intégration : aucun de ces services n'a été connecté ici. La possibilité documentée de backends `responses-api` / `chat-completions` ne prouve pas à elle seule l'acceptation de notre OAuth par speech-to-speech.

Le contrôleur de tour reste unique. Une demande longue possède un `turnId`, une révision et un AbortSignal ; si l'humain reprend, le retour tardif ne parle pas. Un acquiescement local ne doit jamais faire croire qu'une action est accomplie. Les outils passent par les permissions Code Buddy, puis leur résultat revient au contrôleur. Une seule mémoire conversationnelle fait autorité ; les relances n'y ajoutent pas une deuxième réponse contradictoire. Ces règles sont une conception proposée, pas des fonctions garanties du serveur externe.

## Contrat proposé : fournisseur opt-in et configuration validée

`CODEBUDDY_VOICE_REALTIME=true` active exclusivement le nouveau chemin. `CODEBUDDY_VOICE_REALTIME_CONFIG` désigne un JSON ; absence du flag conserve le chemin actuel sans connexion supplémentaire. Activation avec JSON invalide échoue explicitement avant ouverture du micro. Les noms ci-dessous sont **proposés**, pas déjà implémentés.

```mermaid
flowchart LR
  Mic[Micro + référence de lecture] --> AEC[AEC et VAD local]
  AEC --> Session[Contrôleur unique de session realtime]
  Session <--> Provider[Backend hébergé ou speech-to-speech]
  Provider --> Queue[PCM borné et horloge de lecture]
  Queue --> HP[Haut-parleur]
  Queue --> AEC
  Session <--> Agent[Raisonnement long Code Buddy]
```

Interface à prévoir : ouvrir/fermer, envoyer PCM, recevoir événements typés, annuler, tronquer, relever l'usage. Séparer `responseId`, `itemId` et `turnId` ; rattacher chaque chunk à sa génération. À la reprise : stopper/purger localement sans attendre le réseau, annuler si nécessaire, transmettre la durée réellement consommée, éliminer les événements obsolètes. Capabilities négociées/testées au démarrage, dont `truncate` ; si absente, réinitialiser et reconstruire le contexte entendu plutôt que conserver le texte non joué. Pas de repli cloud silencieux après panne du local.

Exemple de contrat local, valeurs de banc à ajuster :

```json
{
  "version": 1,
  "backend": "openai-realtime-compatible",
  "endpoint": "ws://127.0.0.1:8765/v1/realtime",
  "model": "local-gemma",
  "voice": "configured-local-voice",
  "language": "fr",
  "authEnv": null,
  "audio": {"sampleRateHz": 16000, "frameMs": 20, "maxQueueMs": 200, "aec": true},
  "turn": {"vad": "server_vad", "interrupt": true, "truncate": "required", "endSilenceMs": 350},
  "longReasoningProfile": null,
  "limits": {"sessionSeconds": 900, "costUsd": 0},
  "fallback": "manual"
}
```

`model` et `voice` sont des identifiants à résoudre dans le backend choisi, pas des modèles garantis par cet exemple. Le profil hébergé utilisera son URL, son modèle, son taux audio supporté et le nom d'une variable de secret, jamais sa valeur. Les adresses, modèles, périphériques, budgets et seuils restent de la configuration ; aucun endpoint machine ni nom de voix imposé dans la logique.

Schéma documentaire minimal, validé avec l'exemple pendant cette étude :

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "additionalProperties": false,
  "required": ["version", "backend", "endpoint", "model", "voice", "language", "authEnv", "audio", "turn", "longReasoningProfile", "limits", "fallback"],
  "properties": {
    "version": {"const": 1},
    "backend": {"const": "openai-realtime-compatible"},
    "endpoint": {"type": "string", "pattern": "^wss?://[^ ]+$"},
    "model": {"type": "string", "minLength": 1},
    "voice": {"type": "string", "minLength": 1},
    "language": {"type": "string", "minLength": 2},
    "authEnv": {"type": ["string", "null"], "pattern": "^[A-Z][A-Z0-9_]*$"},
    "longReasoningProfile": {"type": ["string", "null"], "minLength": 1},
    "fallback": {"const": "manual"},
    "audio": {
      "type": "object", "additionalProperties": false,
      "required": ["sampleRateHz", "frameMs", "maxQueueMs", "aec"],
      "properties": {
        "sampleRateHz": {"enum": [16000, 24000]},
        "frameMs": {"type": "integer", "minimum": 10, "maximum": 100},
        "maxQueueMs": {"type": "integer", "minimum": 20, "maximum": 1000},
        "aec": {"type": "boolean"}
      }
    },
    "turn": {
      "type": "object", "additionalProperties": false,
      "required": ["vad", "interrupt", "truncate", "endSilenceMs"],
      "properties": {
        "vad": {"enum": ["server_vad", "semantic_vad"]},
        "interrupt": {"type": "boolean"},
        "truncate": {"enum": ["required", "rebuild-context"]},
        "endSilenceMs": {"type": "integer", "minimum": 100, "maximum": 2000}
      }
    },
    "limits": {
      "type": "object", "additionalProperties": false,
      "required": ["sessionSeconds", "costUsd"],
      "properties": {
        "sessionSeconds": {"type": "integer", "minimum": 30, "maximum": 3600},
        "costUsd": {"type": "number", "minimum": 0, "maximum": 100}
      }
    }
  }
}
```

Le futur chargeur devra compléter ce schéma par des validations sémantiques : refuser identifiants et secrets dans l'URL, `ws` seulement sur loopback, endpoint distant en `wss`, variable de secret présente pour le cloud, budget positif si facturé, profil existant, capacités audio et VAD compatibles, paramètres VAD traduits selon backend. Un booléen AEC ne prouve pas son efficacité. Les contrôles documentaires JSON ne testent pas ces fonctions encore absentes.

## Ordre des chantiers et critères de réussite

1. **Harnais commun et base** : réutiliser `src/sensory/voice-latency.ts:9` et le lot latence. Horloge monotone, dernier phonème référencé, première sortie de contenu observée, reprise humaine et arrêt audible. Conserver frontière `software_loopback` ou `device`, ne pas confondre `playback_requested` et son entendu. Pas de corpus privé ni de transcription brute dans les métriques.
2. **Contrôleur + faux backend déterministe** : JSON, opt-in, buffers bornés, reconnexion explicite ; tests des deltas en retard, doubles cancel, coupure réseau, annulation pendant outil et troncature après génération terminée. Flag désactivé : aucun changement du chemin actuel.
3. **Témoin hébergé et AEC réelle** : clé dédiée lorsqu'autorisée, test microphone/haut-parleur puis casque. Garder le moteur local en processus distinct. Une compatibilité de schéma ne remplace pas un essai des événements.
4. **5070 Ti et hybride** : mesurer chaud/froid, VRAM, OOM, contexte court/long et français ; épingler poids et dépendances après audit des licences. Installer uniquement dans l'environnement du banc. Le raisonnement distant ne doit pas bloquer l'écoute ni l'arrêt local.
5. **Décision de bascule** : comparaison A/B aveugle avec le même corpus, mêmes niveaux sonores et périphériques ; activation générale seulement après relecture et accord du responsable du déploiement.

Pour chaque variante : au moins 100 tours chauds, 10 démarrages froids séparés et 50 interruptions (début/milieu/fin de lecture), pauses internes, « oui/non », bruit, écho et requêtes longues. Publier nombre de cas, échecs, p50/p90/p95 et maximum ; exclure aucun échec silencieusement. Mesurer séparément accusé de réception et première réponse utile.

Objectifs de recette proposés : premier son **de contenu** <800 ms au p90 sur les tours simples chauds ; arrêt acoustique <300 ms au p90 après début de reprise humaine ; aucune queue obsolète reprise après annulation ; au moins 95 % des interruptions humaines reconnues et au plus 2 % de fausses interruptions sur les cas négatifs ; aucun tour perdu et aucune auto-conversation sur 30 min de test haut-parleur. Ces cibles nécessitent un réglage de fin de tour et de détection : les délais publiés ne permettent pas de les annoncer acquises. Ne pas réduire arbitrairement le silence pour gagner le score au détriment des phrases suspendues. Rapporter séparément Linux, Windows et réseau : aucune de ces variantes n'a été exécutée dans cette étude.

## À porter dans la méthode

Méthode voix / harnais, étape de comparaison : relever les bornes exactes des métriques (transcript, fin de parole, PCM reçu, son joué) avant de comparer des millisecondes. Relire aussi la matrice des événements à une révision précise : compatibilité Realtime ne garantit pas troncature côté client.

## Mesure des outils

Code Explorer : 2 requêtes, 0 ouverture évitée. `query 'voice pipeline interruption VAD echo playback' --limit 8` puis `query 'makeVoiceReply' --limit 5` ont répondu « No graph snapshot found ». `status` : NOT INDEXED. Une tentative `analyze .` via LM Resizer, sans résultat rendu pendant l'étude, a été interrompue (130) ; lecture ciblée par `rg` ensuite. Limite reproductible : sans index, une requête n'apporte aucune localisation, même pendant l'analyse. Aucune réponse factuellement fausse observée ; les deux réponses étaient inutilisables pour la recherche demandée.

LM Resizer : 2 appels `exec` tentés, dont 1 terminé comptabilisé ; 337 octets bruts → 337 octets rendus, 77 → 77 tokens, gain nul. Les statistiques JSON complètes et les commandes de vérification exactes sont conservées dans le rapport auteur du lot, hors arbre public. L'analyse interrompue n'a rendu aucun octet et ne figurait pas dans `exec_history` lors du relevé intermédiaire ; il faut distinguer appels tentés et commandes terminées comptabilisées. Aucun gain fictif n'est attribué à cet appel. Aucun masquage utile par une vue réduite n'a été constaté.

## Ce que je ne peux pas savoir

Je ne peux pas identifier la version, le fournisseur ni l'acoustique de la démonstration de référence ; garantir la VRAM/latence sur une carte non encore reçue ; prouver l'accès Realtime de son compte ; ni attribuer les retards Lisa sans les traces du lot parallèle. Je n'ai exécuté ni Reachy, ni speech-to-speech, ni un appel API facturé. La qualité française, les licences exactes des poids choisis, l'AEC dans la pièce et l'atteinte des seuils restent des portes de validation avant implémentation puis déploiement.
