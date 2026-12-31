# Third-party notices

## models.dev

`src/config/data/public-model-catalog.json` is a reduced copy of the public catalogue
<https://models.dev> (repository <https://github.com/anomalyco/models.dev>): limits, abilities
and prices of models. Data only, refreshed by `scripts/update-models-catalog.ts`.

```
MIT License

Copyright (c) 2025 models.dev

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
empreintes originales dans UPSTREAM.json. Le NOTICE détaille les adaptations du moteur et des outils.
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

`src/agent/economizer/` réimplémente indépendamment en TypeScript les seuils de preuve, le cycle candidat/confirmé/retiré et la redirection unique décrits par TokenEconomizer (Aaron J. Li et al., Microsoft Research et UC Berkeley, arXiv:2610.22732, https://github.com/microsoft/TokenEconomizer, licence Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0). Aucun source Python ni gabarit de prompt d'origine n'est distribué. Cette mention complète le fichier `NOTICE` également inclus dans le paquet npm.

## Hermes Agent

Repository: <https://github.com/NousResearch/hermes-agent> (MIT). The goal loop and one system
prompt block are ported or borrowed from it:

- `src/goals/goal-state.ts`
- `src/goals/goal-loop.ts`
- `src/daemon/colab-goal.ts`
- `src/commands/handlers/goal-handler.ts`
- `src/prompts/execution-discipline.ts`

Full text of the upstream `LICENSE` file, as published on 2026-12-25:

```
MIT License

Copyright (c) 2025 Nous Research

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

---

Third-Party Credentials and Fork Notice

Open-source forks and redistributions of Hermes Agent need their own Google
Cloud OAuth client and must not reuse Nous Research's Google Cloud OAuth Client
ID. A fork's or redistribution's own OAuth client will not get Connect with
Gemini access unless it is approved by Google. The MIT License above applies to
the software source code and does not grant permission to reuse Nous Research's
registered client credentials.
```

## open-cowork

Repository: <https://github.com/OpenCoworkAI/open-cowork> (MIT). The `cowork/` desktop application
derives from it; `cowork/src/main/mcp/mcp-oauth.ts` is ported from its `mcp-oauth.ts`.

```
MIT License

Copyright (c) 2026 OpenCoworkAI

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

## Buzz

Repository: <https://github.com/block/buzz> (Apache-2.0), commit
`4cd82f513214aad11c2b742ce7cc7c681e8e32a0`. The signed fleet rooms adapt its event shapes and
semantics, re-implemented in TypeScript (no code copied):

- `src/fleet/rooms/room-event.ts`
- `src/fleet/rooms/room-filter.ts`
- `src/fleet/rooms/room-hub.ts`

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

Copyright 2026 Block, Inc.

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## Gemini CLI

Repository: <https://github.com/google-gemini/gemini-cli> (Apache-2.0), Copyright 2025 Google LLC.
`src/context/import-directive-parser.ts` takes the backtick code-region scan of
`findCodeRegions` from `packages/core/src/utils/memoryImportProcessor.ts` and changes it
(tilde fences added).

```
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## Inventaire des dépendances tierces (npm, Rust, Python, Electron)

Le paquet npm `@phuetz/code-buddy` ne redistribue aucun dossier `node_modules/` ni binaire tiers compilé (seuls les sources compilés `dist/`, les ressources, le runtime Python Reachy et les notices sont empaquetés). Les distributions embarquant `node_modules/` ou des runtimes compilés (image Docker `production`, application desktop Code Buddy Cowork, binaires Rust optionnels) s'accompagnent des notices et choix de licences ci-dessous.

### 1. Dépendances npm racine (`package-lock.json` v3)

Inventaire audité sur le verrou racine : **1 681** entrées tierces (**106** directes, **1 575** transitives ; **888** runtime, **793** développement ; **0** `AGPL`, **0** `SSPL`, **0** `GPL` exclusive). Commande reproductible sur installation locale : `node scripts/audit-installed-licenses.mjs .`.

#### Licences copyleft faibles (LGPL / MPL)

- **`@img/sharp-libvips-*` (10 paquets de plateforme, `1.3.4`), `@img/sharp-win32-*` (3, `0.35.5`), `@img/sharp-wasm32` (`0.35.5`)** — **`LGPL-3.0-or-later`** (et `Apache-2.0 AND LGPL-3.0-or-later [AND MIT]` pour les paquets composites). Dépendance runtime transitive via `@huggingface/transformers` → `sharp@0.35.5`. Les bibliothèques natives (`libvips` 8.18.7, `glib`, `fribidi`, `libexif`, `libheif`, `librsvg`, `pango`, `proxy-libintl`) sont chargées dynamiquement et non modifiées ; `sharp-libvips` embarque également **`cairo` 1.18.6 sous licence `MPL-1.1`**. Sources amont : https://github.com/lovell/sharp-libvips et https://github.com/lovell/sharp.
- **`@resvg/resvg-js@2.6.2`** (+ 12 paquets binaires de plateforme) — **`MPL-2.0`**. Dépendance runtime directe (`dependencies`), non modifiée. Sources amont : https://github.com/yisibl/resvg-js.
- **`web-push@3.6.7`** — **`MPL-2.0`**. Dépendance runtime optionnelle (`optionalDependencies`, import dynamique dans `src/server/mobile/push.ts`), non modifiée. Sources amont : https://github.com/web-push-libs/web-push.
- **`postcss-values-parser@6.0.2`** — **`MPL-2.0`**. Dépendance de développement uniquement (`madge`), non redistribuée.

#### Double licences : choix explicite retenu

- **`jszip@3.10.1`** (racine & `vscode-extension/`, `3.10.2` dans `cowork/`) — double licence `(MIT OR GPL-3.0-or-later)` ; **Code Buddy retient explicitement la licence MIT**. Copyright (c) 2009–2016 Stuart Knightley, David Duponchel, Franz Buchinger, António Afonso. Source : https://github.com/Stuk/jszip.
- **`expand-template@2.0.3`** (racine, `cowork/`, `vscode-extension/`) — double licence `(MIT OR WTFPL)` ; **Code Buddy retient explicitement la licence MIT**.
- **`dompurify@3.4.11`** (`cowork/`) — double licence `(MPL-2.0 OR Apache-2.0)` ; **Code Buddy Cowork retient explicitement la licence Apache-2.0**. Source : https://github.com/cure53/DOMPurify.

#### Dépendances npm sans champ `license` dans `package-lock.json` (vérifiées par fichiers `LICENSE*`)

- **`exif-parser@0.1.12`** — **MIT** (`LICENSE.md`, Copyright (c) 2010 Bruno Windels, Daniel Leinich ; runtime transitif via `terminal-image` / `jimp`).
- **`png-js@1.0.0`** — **MIT** (`LICENSE`, Copyright (c) 2017 Devon Govett ; runtime transitif via `pdfkit`).
- **`dom-walk@0.1.2`** — **MIT** (`LICENCE` et champ historique `licenses`, Copyright (c) 2012 Raynos ; runtime transitif optionnel).
- **`@mistralai/mistralai@1.14.1`** (`cowork/`) — **Apache-2.0** (`LICENSE`).
- **`khroma@2.1.0`** (`cowork/`) — **MIT** (`LICENSE`).
- **`qrcode-terminal@0.12.0`** (sous `npm`, développement uniquement) — **Apache-2.0** (`LICENSE`).

#### Provenances et licences particulières

- **`xlsx@0.20.3`** — **Apache-2.0** (SheetJS, dépendance optionnelle résolue depuis `https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`, intégrité verrouillée dans `package-lock.json`).
- **`usearch@2.21.4`** — **Apache-2.0** (chaîne non-SPDX `"Apache 2.0"` dans son manifeste, fichier `LICENSE` Apache-2.0 ; dépendance optionnelle).
- **`argparse@2.0.1`** — **Python-2.0** (runtime transitif via `js-yaml` / `markdown-it`).
- **`@picovoice/porcupine-node@4.0.1`** — dépendance optionnelle (`optionalDependencies`, `src/voice/wake-word.ts`). Son `package.json` déclare `Apache-2.0` sans fichier `LICENSE` embarqué ; ses binaires natifs (`.node`/`.pv`/`.ppn`) et mots-clés personnalisés exigent une `AccessKey` Picovoice soumise aux conditions commerciales de Picovoice. Non redistribuée dans le tarball npm ni dans le runtime Cowork par défaut ; tout opérateur qui l'installe doit vérifier ses droits auprès de Picovoice.

### 2. Dépendances Rust (`Cargo.lock`)

- **`option-ext@0.2.0`** — **`MPL-2.0`** (Copyright Simon Ochsenreither, https://github.com/soc/option-ext, empreinte Cargo SHA-256 `04744f49eae99ab78e0d5c0b603ab218f515ea8cfe5a456d7629ad883a3b6e7d`). Présente dans `buddy-sense/Cargo.lock` derrière la fonctionnalité optionnelle `--features stt` (`buddy-sense` → `sherpa-rs@0.6.8` → `sherpa-rs-sys@0.6.8` `[build-dependencies.dirs]` → `dirs` → `dirs-sys` → `option-ext`). Utilisée uniquement par le script de compilation `build.rs` de `sherpa-rs-sys`, non modifiée et non liée dans le binaire `buddy-sense` final. Voir également `buddy-sense/THIRD-PARTY.md`.
- **`r-efi@5.3.0` / `6.0.0`** (`buddy-sense/Cargo.lock`, `buddy-memory/Cargo.lock`) — `(MIT OR Apache-2.0 OR LGPL-2.1-or-later)` ; **Code Buddy retient MIT / Apache-2.0**.

### 3. Dépendances Python optionnelles (`buddy-vision/`)

- **`buddy-vision/requirements.txt`** déclare les dépendances de base (`opencv-python-headless`, `mediapipe`, `numpy`, `websocket-client`).
- **`ultralytics`** (**`AGPL-3.0`** constatée sur la version `8.4.80`) : dépendance strictement optionnelle, absente de `buddy-vision/requirements.txt` et jamais embarquée dans le paquet npm ni dans Cowork. Elle n'est installée que si l'opérateur exécute explicitement `BUDDY_VISION_INSTALL_YOLO=1 ./setup.sh` (`buddy-vision/setup.sh`, `buddy-vision/watch.py`). Tout déploiement ou redistribution activant cette option doit respecter les obligations de l'AGPL-3.0.

### 4. Code Buddy Cowork (Electron / Chromium)

Les distributions packagées de `cowork/` embarquent :
- **Electron** (`35.7.5`, licence MIT, fichier `LICENSE.electron.txt` à la racine de la distribution),
- **Chromium** (`LICENSES.chromium.html` à la racine de la distribution, recensant 389 composants tiers dont les bibliothèques LGPL/MPL intégrées à Chromium telles que `liblouis` et `FFmpeg`),
- Les notices produit (`LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `COWORK-LICENSE`) ainsi que les fichiers `LICENSE*` des paquets embarqués dans `app.asar` et `resources/node_modules`.
