#!/usr/bin/env bash
set -euo pipefail
unset CDPATH GLOBIGNORE
shopt -s dotglob
cd "$(dirname "$0")/.."

if [[ $# != 1 || ( $1 != deploy && $1 != rollback ) ]]; then
  echo 'Usage: bash scripts/deploy-roam.sh deploy|rollback' >&2
  exit 2
fi

fail() {
  echo "$1" >&2
  exit 1
}

# Only remove regular files from the flat package that pack-roam.ts produces.
check_build() {
  local folder=$1 file
  [[ ! -L $folder && -d $folder ]] || fail "Expected a real folder at $folder."
  for file in "$folder"/*; do
    [[ ! -L $file && -f $file ]] || fail "Expected a regular file at $file."
    case ${file##*/} in
      .petrus-roam|plugin.json|plugin.ts|README.md|package.json|tsconfig.json|biome.json|worker.ts|web.tsx|server.ts) ;;
      *) fail "Unexpected file: $file. Move it before deployment." ;;
    esac
  done
  [[ -f $folder/plugin.json ]] && cmp -s "$folder/.petrus-roam" - <<< 'henriquebastos.petrus' ||
    fail "Not a packed Petrus plugin: $folder."
}

[[ ${HOME:-} == /* && -d $HOME ]] || fail 'Set HOME to an absolute folder path.'
root=$HOME/.local/share/petrus
for path in "$HOME" "$HOME/.local" "$HOME/.local/share" "$root"; do
  [[ ! -L $path ]] || fail "Refusing symbolic link: $path."
done
current=$root/current
previous=$root/previous
staging=$root/.deploy

cleanup() {
  # Restore the live folder if the second rename failed. Never delete a stranded build.
  if [[ -d $staging/old && ! -e $current && ! -L $current ]]; then
    mv "$staging/old" "$current"
  fi
  rm -rf "$staging/petrus"
  rmdir "$staging"
}

umask 077
mkdir -p "$root"
mkdir "$staging" || fail "Another deployment is active or stopped early. Inspect $staging."
trap cleanup EXIT

if [[ $1 == deploy ]]; then
  bash scripts/verify-roam.sh "$staging/petrus"
  check_build "$staging/petrus"
  next=$staging/petrus
else
  [[ -d $previous ]] || fail 'No previous build to restore.'
  next=$previous
fi

if [[ -e $previous || -L $previous ]]; then
  check_build "$previous"
  [[ -d $current ]] || fail "Missing current build: $current."
fi
if [[ -e $current || -L $current ]]; then
  check_build "$current"
fi

# Finish the short sequence of renames even if the caller interrupts the script.
trap '' HUP INT TERM
if [[ -d $current ]]; then
  mv "$current" "$staging/old"
fi
mv "$next" "$current"
if [[ $1 == deploy && -d $previous ]]; then
  rm -f -- "$previous"/*
  rmdir "$previous"
fi
if [[ -d $staging/old ]]; then
  mv "$staging/old" "$previous"
fi
printf 'Petrus folder source: %s\n' "$current"
