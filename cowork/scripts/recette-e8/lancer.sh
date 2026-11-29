#!/usr/bin/env bash
# Lance une construction Cowork sous Xvfb 1440×900, données Electron ET HOME isolés.
# usage : lancer.sh <dossier-cowork-construit> <dossier-de-run> <port-cdp> <port-inspect> <display>
# Aucune clé de fournisseur : aucun message n'est envoyé à un modèle. <dossier-de-run> est EFFACÉ puis
# recréé : le placer sous _qa/ (ignoré par git), jamais dans un profil réel.
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
APP=$1; RUN=$2; PORT=$3; INSPECT=$4; DISP=$5
rm -rf "$RUN"; mkdir -p "$RUN/donnees" "$RUN/home"
export HOME="$RUN/home" XDG_CONFIG_HOME="$RUN/home/.config" XDG_DATA_HOME="$RUN/home/.local/share" XDG_CACHE_HOME="$RUN/home/.cache"
export NODE_ENV=production CODEBUDDY_ENGINE_PATH="$REPO/dist"
Xvfb ":$DISP" -screen 0 1440x900x24 -nolisten tcp >"$RUN/xvfb.log" 2>&1 &
XPID=$!
trap 'kill $XPID 2>/dev/null' EXIT
sleep 1
cd "$APP"
DISPLAY=":$DISP" ./node_modules/electron/dist/electron --no-sandbox --disable-gpu \
  --user-data-dir="$RUN/donnees" --remote-debugging-port="$PORT" --inspect="$INSPECT" ./dist-electron/main/index.js
