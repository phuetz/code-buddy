#!/usr/bin/env bash
# gitleaks 8.30.1, linux/x86_64 seulement. La somme fige le tar.gz officiel
# (vérifiée le 2026-10-25 contre le fichier de sommes de la release). On ne
# re-télécharge pas cette somme depuis la même release au moment de la CI.
#
# Piège : gitleaks 8.30.1 charge TOUJOURS le .gitleaksignore situé à la racine
# de --source. --gitleaks-ignore-path /dev/null ne le désactive pas, pas plus
# qu'un dossier vide. Pour mesurer sans exception, il faut sortir ce fichier
# de l'arbre source. Le nom conventionnel est conservé : un `gitleaks detect`
# nu reste aligné sur cette CI.
#
# Surface : HEAD, index et fichiers suivis ou non ignorés du répertoire de travail.
# L’historique complet reste exclu. --source doit rester « . » pour que
# les empreintes de .gitleaksignore conservent leurs chemins relatifs.
set -euo pipefail

VERSION=8.30.1
TARBALL="gitleaks_${VERSION}_linux_x64.tar.gz"
SUM=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
BINARY_SUM=88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"

cleanup() {
  if [[ "${CODEBUDDY_KEEP_QA_ARTIFACTS:-}" == true ]]; then
    printf 'Gitleaks QA artifacts retained: %s\n' "$@"
  else
    rm -rf -- "$@"
  fi
}

refuse_null_ignore() {
  echo "gitleaks ${VERSION} charge toujours .gitleaksignore à la racine de --source." >&2
  echo "--gitleaks-ignore-path /dev/null ne désactive pas cette liste, ni un dossier vide." >&2
  echo "Pour un contrôle sans exception, déplacer .gitleaksignore hors de la source." >&2
  exit 2
}

previous=""
for arg in "$@"; do
  if [[ "$arg" == "--gitleaks-ignore-path=/dev/null" ]]; then
    refuse_null_ignore
  fi
  if [[ "$previous" == "--gitleaks-ignore-path" && "$arg" == "/dev/null" ]]; then
    refuse_null_ignore
  fi
  previous="$arg"
done

system="$(uname -s)"
arch="$(uname -m)"
if [[ "$system" != "Linux" || "$arch" != "x86_64" ]]; then
  echo "Plateforme non prise en charge : ${system}/${arch}. Ce lanceur gitleaks ${VERSION} exige Linux/x86_64." >&2
  exit 2
fi

cache="${XDG_CACHE_HOME:-${TMPDIR:-/tmp}}/gitleaks-${VERSION}-linux-x64"
mkdir -p "$cache"
bin="${cache}/gitleaks"
# Un binaire local identique à celui de l’archive officielle évite le réseau.
installed="$(command -v gitleaks || true)"
if [[ -n "$installed" && -x "$installed" ]] && printf '%s  %s\n' "$BINARY_SUM" "$installed" | sha256sum -c - >/dev/null 2>&1; then
  bin="$installed"
fi
if [[ -x "$bin" ]] && ! printf '%s  %s\n' "$BINARY_SUM" "$bin" | sha256sum -c - >/dev/null 2>&1; then
  echo 'Binaire gitleaks en cache non conforme à la somme attendue.' >&2
  exit 2
fi
if [[ ! -x "$bin" ]]; then
  tmp="$(mktemp -d)"
  trap 'cleanup "$tmp"' EXIT
  url="https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${TARBALL}"
  curl -fsSL "$url" -o "${tmp}/${TARBALL}"
  echo "${SUM}  ${tmp}/${TARBALL}" | sha256sum -c -
  tar -xzf "${tmp}/${TARBALL}" -C "$tmp" gitleaks
  printf '%s  %s\n' "$BINARY_SUM" "${tmp}/gitleaks" | sha256sum -c -
  install -m 0755 "${tmp}/gitleaks" "$bin"
  cleanup "$tmp"
  trap - EXIT
fi

scan="$(mktemp -d)"
scan="$(cd "$scan" && pwd -P)"
trap 'cleanup "$scan"' EXIT
exported=false
if [[ -e "$ROOT/.git" || -L "$ROOT/.git" ]]; then
  # A broken .git must fail, never downgrade to an exported-tree scan.
  git -C "$ROOT" archive --format=tar HEAD | tar -x -C "$scan"
else
  exported=true
  # Check the export itself, even when a parent happens to be a Git repository.
  # No exclusions and no dereferencing: installed dependencies can live outside
  # the export behind a relative symlink. TMPDIR must also be outside this tree.
  case "$scan/" in "$ROOT/"*) echo 'TMPDIR must be outside the exported tree.' >&2; exit 2;; esac
  tar -C "$ROOT" -cf - . | tar -xf - -C "$scan"
fi
(
  cd "$scan"
  "$bin" detect \
    --no-git \
    --source . \
    --gitleaks-ignore-path .gitleaksignore \
    --redact \
    --no-banner \
    --exit-code 1
)

if [[ "$exported" == true ]]; then exit 0; fi

# L’archive HEAD ne contient ni les modifications en cours ni les nouveaux
# fichiers. Préserver leurs chemins relatifs dans une seconde surface isolée.
work="$(mktemp -d)"
list="$(mktemp)"
trap 'cleanup "$scan" "$work" "$list"' EXIT
(
  cd "$ROOT"
  git ls-files -z --cached --others --exclude-standard | while IFS= read -r -d '' path; do
    if [[ -e "$path" || -L "$path" ]]; then printf '%s\0' "$path"; fi
  done > "$list"
  tar --null --verbatim-files-from --no-recursion -cf - -T "$list" | tar -xf - -C "$work"
)
(
  cd "$work"
  "$bin" detect --no-git --source . --gitleaks-ignore-path .gitleaksignore --redact --no-banner --exit-code 1
)
# Le contenu indexé peut différer du fichier de travail : le contrôler aussi.
(
  cd "$ROOT"
  "$bin" git --staged --gitleaks-ignore-path .gitleaksignore --redact --no-banner --exit-code 1
)
