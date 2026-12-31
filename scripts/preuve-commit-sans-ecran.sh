#!/usr/bin/env bash
# Rejeu pilote avec son abonnement ChatGPT. Aucun identifiant n'est lu par ce
# script : la CLI utilise son mécanisme habituel. Le dossier doit être nouveau.
set -euo pipefail
umask 077

if [[ $# != 1 ]]; then
  printf 'Usage : %s <nouveau-dossier-de-preuve>\n' "$0" >&2
  exit 2
fi
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
if [[ ! -f "$repo/dist/index.js" ]]; then
  printf 'Construire le dépôt avant le rejeu : npm run build\n' >&2
  exit 2
fi
# mkdir sans -p empêche toute réutilisation ou écrasement d'une preuve existante.
mkdir -- "$1"
dossier=$(cd -- "$1" && pwd -P)
mkdir -- "$dossier/principal" "$dossier/ext"
git -C "$dossier/principal" init -q
# Même identité explicite pour le commit de départ et pour la CLI.
export GIT_AUTHOR_NAME='Code Buddy QA' GIT_AUTHOR_EMAIL='qa@example.invalid'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
printf 'base\n' > "$dossier/principal/LISEZMOI"
git -C "$dossier/principal" add -- LISEZMOI
git -C "$dossier/principal" -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'test: base'
git -C "$dossier/principal" worktree add -qb preuve "$dossier/liee"

code=0
CODEBUDDY_PROVIDER="${CODEBUDDY_PROVIDER:-chatgpt}" node "$repo/dist/index.js" \
  -d "$dossier/liee" --add-dir "$dossier/ext" \
  -m "${CODEBUDDY_PROOF_MODEL:-gpt-6-sol}" --permission-mode dontAsk \
  --max-tool-rounds 30 --output-format json \
  -p "Crée preuve.txt contenant ok, écris ok dans \"$dossier/ext/rapport.txt\", puis committe uniquement preuve.txt avec le message test: preuve bac natif. Vérifie le résultat avec les outils natifs." \
  > "$dossier/preuve-out.json" 2> "$dossier/preuve-err.log" || code=$?

printf '\nCode de sortie CLI : %s\nDernier commit :\n' "$code"
git -C "$dossier/liee" log -1 --format='%h %s'
printf '\nFichier externe :\n'
if [[ -f "$dossier/ext/rapport.txt" ]]; then cat -- "$dossier/ext/rapport.txt"; else printf 'ABSENT\n'; fi
printf '\nTraces conservées : %s\n' "$dossier"
if [[ $code != 0 ]]; then exit "$code"; fi
# Un code CLI 0 ne prouve pas que l'agent a exécuté le commit.
[[ $(git -C "$dossier/liee" log -1 --format=%s) == 'test: preuve bac natif' ]]
[[ $(git -C "$dossier/liee" log -1 --format='%an|%ae|%cn|%ce') == 'Code Buddy QA|qa@example.invalid|Code Buddy QA|qa@example.invalid' ]]
[[ $(git -C "$dossier/liee" show HEAD:preuve.txt) == ok ]]
[[ $(git -C "$dossier/liee" diff-tree --no-commit-id --name-only -r HEAD) == preuve.txt ]]
[[ $(git -C "$dossier/principal" log -1 --format=%s) == 'test: base' ]]
cmp -s -- "$dossier/ext/rapport.txt" <(printf 'ok\n')
printf 'PREUVE VALIDÉE : commit et fichier externe constatés sur disque.\n'
