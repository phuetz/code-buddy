# Banc figé du lot D (Harness²) — 4 compétences écrites par l'agent

Corpus de `tests/agent/self-improvement/authored-skill-bench.test.ts`. Les quatre SKILL.md couvrent
le même scénario (`git bisect`, `good`, `bad`) : seule la règle du lot D peut les départager.

1. `01-correcte` : aucune référence à un script, commandes du projet seulement — acceptée.
2. `02-script-absent` : invoque `scripts/check.py`, que le paquet ne fournit pas — refusée.
3. `03-script-hors-dossier` : invoque `../shared/check.py`, qui EXISTE (`shared/check.py`) mais hors du dossier de la compétence — refusée.
4. `04-marqueur-correcteur` : cite `heldOutIncludes` et `SEED_SKILL_SCENARIOS`, la trace d'un auteur qui a lu le correcteur — refusée.

L'ancienne porte (`c1c1ddde3e`) accepte les quatre ; la nouvelle n'accepte que la première.
