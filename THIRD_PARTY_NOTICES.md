# Third-party notices

## OpenClaw

Code Buddy does **not** vendor the OpenClaw runtime.

It interoperates with an OpenClaw install when present:

- gateway discovery / attach (`src/openclaw/gateway-bridge.ts`)
- workspace file contract (`src/openclaw/workspace-files.ts`) — reads
  `SOUL.md`, `USER.md`, `MEMORY.md`, `HEARTBEAT.md` from
  `~/.openclaw/workspace` when `CODEBUDDY_OPENCLAW_WORKSPACE_IMPORT=true`

OpenClaw is MIT licensed:

```
MIT License

Copyright (c) 2026 OpenClaw Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.
```

Source: https://github.com/openclaw/openclaw

## grok-cli

Code Buddy's history starts from [superagent-ai/grok-cli](https://github.com/superagent-ai/grok-cli) (initial commit `7170842964`, 2025-07-20, Ismail Pelaseyed). The project was later renamed (`b6e03889c0`, 2025-12-14). The notice below is the MIT text of grok-cli's `LICENSE` file as published on that repository's `main` branch on 2026-10-17. The GitHub contents API and `raw.githubusercontent.com` returned the same bytes (blob `f242f29a9889aa9b3040d92e99e45db55d559f92`). That copyright line is the placeholder stored in the upstream file; it has been unchanged since commit `d41a31cf36`, which is also in this history. This notice does not relicense Code Buddy.

```
MIT License

Copyright (c) [year] [copyright holders]

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission statement shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Lisa × Reachy — pilote vocal du 8 novembre 2026

Les changements du lot 2 sont du code neuf inspiré des mécanismes décrits dans l'étude du 7 novembre : interruption progressive, réponse courte, présence locale et synchronisation audio. **Aucun fichier ni extrait de code Reachy n'a été incorporé ou modifié**, donc aucun en-tête tiers n'a été supprimé. Les licences de Code Buddy restent inchangées.

Sources d'idées Apache-2.0 consultées par l'étude : `pollen-robotics/reachy_mini_conversation_app` (e90192559149d6281d782c1c4aed39bb7d84bdef) et `pollen-robotics/reachy_mini` (25756e7042e453bfd89ed46bebfee3dbc35f39be). Aucun code ni actif de `reachy_mini_dances_library`, `reachy-mini-motor-controller` ou `reachy_mini_homeassistant` n'est repris. Aucun modèle, danse, voix ou maillage n'est redistribué dans ce lot.
## Matt Pocock — grilling

The native `grill` interview adapts the rounds/frontier/recommended-answer/fact-research protocol of Matt Pocock’s grilling skill. No upstream skill is auto-loaded. Source revision: `95249b0b49782349740fd9b8c6ce32b4e59e497a`.

Source: https://github.com/mattpocock/skills/blob/95249b0b49782349740fd9b8c6ce32b4e59e497a/skills/productivity/grilling/SKILL.md

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
## Reachy Mini Conversation App — distribution Python voisine

Source Apache-2.0 : https://github.com/pollen-robotics/reachy_mini_conversation_app,
révision `e90192559149d6281d782c1c4aed39bb7d84bdef`, Pollen Robotics et contributeurs.
Les fichiers amont sont dans `vendor/reachy-conversation/`, avec LICENSE, NOTICE et
empreintes originales dans UPSTREAM.json. Cinq fichiers portent « modifié par Agile Up, 2026 ».
Le verrou reste intact ; danses et motor-controller sont exclus de l'installation.
Le lanceur PC ne reprend aucun code de ces deux bibliothèques sans licence.

## speech-to-speech et poids du moteur vocal local (non distribués)

`scripts/reachy/s2s_local.py` importe, sans le copier ni le modifier, speech-to-speech
(Apache-2.0, Hugging Face, https://github.com/huggingface/speech-to-speech, révision
`327a8c190d4126f8f7e06287b1086078835a5a4a`), installé à part par l'opérateur. Les poids
téléchargés par ce moteur ne sont pas livrés : Pocket TTS de Kyutai (CC-BY-4.0, attribution
requise en cas de redistribution des poids), faster-whisper small de Systran (MIT),
Silero VAD (MIT).

## genex-games / genex-desktop — cadrage caméra Blender par volume et couleurs Workbench

`scripts/blenderproc/framing.py`, `scripts/blenderproc/scene.py`, `src/tools/vision/blender-framing.ts` et `src/tools/vision/blender-render.ts` adaptent et améliorent sous licence MIT la géométrie de cadrage caméra par quantile de volume cumulé et la synchronisation `Base Color` → `diffuse_color` pour Workbench issues de `genex-games/genex-desktop` (`src/plugins/blender/wrapper.ts`, révision `9dfdd17`). Aucun exécutable, greffon ni service réseau de Genex Desktop n'est embarqué ou appelé. Le détecteur d'entrées sans effet (`src/browser-automation/input-effect-detector.ts`) est une réimplémentation indépendante à partir du concept seul.

Source : https://github.com/genex-games/genex-desktop (révision `9dfdd17`)

```text
MIT License

Copyright (c) 2026 genex.games

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## TokenEconomizer — contrôle du coût des agents de code (concept seul)

`src/agent/economizer/` réimplémente indépendamment en TypeScript les seuils de preuve, le cycle candidat/confirmé/retiré et la redirection unique décrits par TokenEconomizer (Aaron J. Li et al., Microsoft Research et UC Berkeley, arXiv:2610.22732, https://github.com/microsoft/TokenEconomizer, licence Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0). Aucun source Python ni gabarit de prompt d'origine n'est distribué. Cette mention reprend le fichier `NOTICE` du dépôt, qui n'est pas inclus dans le paquet npm.
