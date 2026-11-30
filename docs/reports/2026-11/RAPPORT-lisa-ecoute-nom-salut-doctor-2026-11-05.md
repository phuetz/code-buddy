# Lisa : prénom approché, salutations répétées, faux échecs du doctor (5/11/2026)

Agent : Claude Opus 5.5. Branche `opus/lisa-ecoute-nom-salut-doctor-5nov`, départ `c45099e605`.

## Contexte
Le 5/11 au soir, Lisa ne répondait plus. Cause racine hors code : profil de carte du micro BRIO sur « off »
(corrigé à la main, pile PipeWire relancée). Ce lot corrige trois défauts secondaires repérés pendant le diagnostic.

## Défauts visés
1. `src/sensory/respond-decider.ts` `fuzzyNameMatch` : un nom d'un seul mot ne passe qu'exact (+ liza/lissa).
2. `isDirectGreeting` : « salut salut salut » n'est pas reconnu.
3. `buddy assistant doctor` : faux échecs (sonde `/models` avec jeton OAuth ChatGPT ; unités systemd inexistantes).

## Verdict
LIVRÉ LOCAL (2 défauts corrigés sur 3, le 3e écarté preuves à l'appui). Tête : voir `git log -1` de la branche ; code `77a37c0d89`, `a3a6d3f702`, `05773a4180`.

## Défaut → test → avant / après
| Défaut | Test | Ancien code | Correctif |
|---|---|---|---|
| « Salut. Salut, salut. » classé ambiant (entendu réellement le 5/11 à 19 h 59) | `tests/sensory/respond-decider.test.ts` « same greeting repeated » | rouge 1/54 | vert 54/54 |
| `/api/health/ready` en 503 : `providerApi` = « chatgpt API returned 401 » (jeton OAuth envoyé à `/models`) → Brain FAIL | `tests/server/health-ready-chatgpt-oauth.test.ts` | rouge (fetch appelé 1 fois) | vert |
| Pocket TTS et Cowork CDP en FAIL alors que leurs unités n'existent pas sur la machine | `tests/doctor/assistant-runtime.test.ts` (2 nouveaux cas) | rouge 2/12 | vert 12/12 ; une unité installée muette reste en échec |

## Défaut écarté : le prénom
`fuzzyNameMatch` n'accepte que « lisa », « liza », « lissa ». Sur 14 735 phrases transcrites du 25/10 au 5/11, aucune
variante n'apparaît (4 « Lisa » exacts, tous reconnus). « lise » est refusé exprès depuis `9aceeef19e` (26/09, mot
ordinaire : « que je lise »), test à l'appui. Rien n'a été changé.

## Vérifications
- Suites `tests/sensory`, `tests/doctor`, CLI doctor et 5 fichiers santé serveur : 1 051 réussis, 4 ignorés, 1 à faire.
- `npm run typecheck` : 0. ESLint sur les 6 fichiers touchés : 0.
- Chaîne réelle depuis les sources : `buddy assistant doctor` → Pocket TTS et Cowork `[ABSENT] not-installed`,
  « 5 healthy, 1 unhealthy, 0 unknown, 2 not installed ». Brain reste en 503 tant que le cerveau tourne sur l'ancienne
  construction. Route `/ready` d'essai avec la vraie détection : plus de contrôle `providerApi`.

## À porter dans la méthode
Avant de corriger un défaut de reconnaissance vocale, compter les transcriptions réelles dans le journal : le défaut
« prénom » supposé pendant le diagnostic n'existait pas, et la règle stricte était une décision voulue.

## Ce que je ne peux pas savoir
- Si le cerveau reconstruit et relancé passe vraiment `/ready` à 200 (action de l’opérateur).
- Si la répétition de salutation déclenche des réponses à la télévision ; aucune occurrence dans les journaux depuis le 25/10.

## Mesure des outils
`lm-resizer exec` sur la suite de 1 056 tests : sortie réduite aux lignes utiles. Code Explorer non utilisé : fichiers
connus d'avance par le diagnostic.
