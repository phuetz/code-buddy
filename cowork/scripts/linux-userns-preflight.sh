#!/usr/bin/env bash
#
# linux-userns-preflight.sh — dit, avant de lancer Electron AVEC son bac à sable,
# si Ubuntu (23.10+, 24.04) va le refuser, et explique quoi faire. Ne propose
# jamais --no-sandbox : ce serait désactiver la protection au lieu de la permettre.
#
# Usage : linux-userns-preflight.sh ELECTRON [--sysctl FICHIER] [--apparmor-dir DOSSIER] [--sandbox FICHIER]
#   ELECTRON        binaire Electron qui sera lancé
#   --sysctl        défaut /proc/sys/kernel/apparmor_restrict_unprivileged_userns
#   --apparmor-dir  défaut /etc/apparmor.d
#   --sandbox       défaut $(dirname ELECTRON)/chrome-sandbox
#
# Code de sortie : 0 le bac à sable peut démarrer ; 3 bloqué (explication sur
# stderr) ; 2 usage.
set -euo pipefail

usage() { sed -n '/^# Usage :/,/^#$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; }

ELECTRON="${1:-}"
[ -n "$ELECTRON" ] || { usage; exit 2; }
shift
SYSCTL=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
APPARMOR_DIR=/etc/apparmor.d
SANDBOX="$(dirname "$ELECTRON")/chrome-sandbox"
while [ $# -gt 0 ]; do
  case "$1" in
    --sysctl) shift; SYSCTL="${1:?--sysctl requiert une valeur}" ;;
    --apparmor-dir) shift; APPARMOR_DIR="${1:?--apparmor-dir requiert une valeur}" ;;
    --sandbox) shift; SANDBOX="${1:?--sandbox requiert une valeur}" ;;
    *) echo "option inconnue : $1" >&2; usage; exit 2 ;;
  esac
  shift
done

# Sans la restriction (autre distribution, Ubuntu 22.04, sysctl à 0), Chromium
# crée ses espaces de noms lui-même.
restrict=$(cat "$SYSCTL" 2>/dev/null || true)
[ "$restrict" = 1 ] || exit 0

# Voie 1 : chrome-sandbox appartient à root et porte le bit setuid.
if [ -f "$SANDBOX" ] && [ -u "$SANDBOX" ] && [ "$(stat -c %u "$SANDBOX" 2>/dev/null || echo -)" = 0 ]; then
  exit 0
fi

# Voie 2 : un profil AppArmor nomme ce binaire et lui accorde userns. Le chargement
# effectif n'est pas lisible sans root (/sys/kernel/security/apparmor) : on lit le
# fichier du profil, qu'apparmor.service charge au démarrage.
electron_real=$(realpath -e -- "$ELECTRON" 2>/dev/null || printf '%s' "$ELECTRON")
# Le chemin du binaire figure entre guillemets ("…") ou nu (sans espace) dans une ligne
# non commentée, suivi d'un espace, d'une accolade ou de la fin de ligne. Le chemin passe
# par l'environnement (ENVIRON) pour qu'awk n'interprète pas ses barres obliques inverses.
names_binary() {
  PREFLIGHT_BINARY="$electron_real" awk '
    BEGIN { p = ENVIRON["PREFLIGHT_BINARY"]; q = "\"" p "\"" }
    {
      line = $0; sub(/^[[:space:]]+/, "", line)
      if (substr(line, 1, 1) == "#") next
      if (index(line, q) > 0) { found = 1; exit }
      n = split(line, fields, /[[:space:]]+/)
      for (i = 1; i <= n; i++) {
        f = fields[i]; sub(/[{]$/, "", f)
        if (f == p) { found = 1; exit }
      }
    }
    END { exit found ? 0 : 1 }' "$1" 2>/dev/null
}
if [ -d "$APPARMOR_DIR" ]; then
  for profile in "$APPARMOR_DIR"/*; do
    [ -f "$profile" ] || continue
    if names_binary "$profile" && grep -qE '^[[:space:]]*userns,' "$profile" 2>/dev/null; then
      exit 0
    fi
  done
fi

{
  echo "Cowork ne peut pas démarrer avec le bac à sable de Chromium sur ce système :"
  echo "  - kernel.apparmor_restrict_unprivileged_userns vaut 1 (restriction d'Ubuntu 23.10 et plus) ;"
  echo "  - aucun profil AppArmor de $APPARMOR_DIR n'accorde userns à $electron_real ;"
  if [ -f "$SANDBOX" ]; then
    echo "  - $SANDBOX n'appartient pas à root avec le bit setuid."
  else
    echo "  - $SANDBOX est absent."
  fi
  echo "Ce lanceur ne désactive pas le bac à sable (pas de --no-sandbox). Deux voies, avec les droits administrateur :"
  echo "  1. Paquet Debian (recommandé) : il installe le profil /etc/apparmor.d/code-buddy-cowork."
  echo "       cd cowork && sudo apt install \"./release/Code Buddy Cowork-<version>-linux-amd64.deb\""
  echo "       sudo apparmor_status | grep code-buddy-cowork"
  echo "       code-buddy-cowork"
  if [ -f "$SANDBOX" ]; then
    echo "  2. Electron de développement : rendre son assistant de bac à sable setuid root."
    echo "       sudo chown root:root \"$SANDBOX\" && sudo chmod 4755 \"$SANDBOX\""
  else
    echo "  2. Electron de développement : réinstaller Electron (cd cowork && npm ci) pour retrouver chrome-sandbox, puis :"
    echo "       sudo chown root:root \"$SANDBOX\" && sudo chmod 4755 \"$SANDBOX\""
  fi
} >&2
exit 3
