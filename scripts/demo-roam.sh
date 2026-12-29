#!/usr/bin/env bash
set -euo pipefail
unset CDPATH
cd "$(dirname "$0")/.."

chrome() {
  if [[ -n ${CHROMIUM_BIN:-} ]]; then
    command -v "$CHROMIUM_BIN"
    return
  fi
  local name
  for name in '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
    '/Applications/Chromium.app/Contents/MacOS/Chromium' google-chrome google-chrome-stable chromium chromium-browser; do
    command -v "$name" && return
  done
  return 1
}

if ! binary=$(chrome); then
  echo 'Install Chrome or Chromium, or set CHROMIUM_BIN to its executable.' >&2
  exit 1
fi
[[ $binary == /* ]] || binary="$PWD/$binary"
if [[ $OSTYPE == linux* && -z ${DISPLAY:-}${WAYLAND_DISPLAY:-} ]]; then
  echo 'Run the demo from a graphical desktop.' >&2
  exit 1
fi

work=$(mktemp -d /tmp/petrus-demo.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir "$work/home" "$work/tmp"
node scripts/pack-roam.ts "$work/petrus"
ln -s "$PWD/packages/pi-roam/node_modules" "$work/node_modules"
ln -s "$PWD/packages/pi-roam/test" "$work/test"

# Pi's test driver supplies a temporary profile. Keep its isolation but show a normal, sandboxed window.
cat >"$work/visible-chrome" <<'CHROME'
#!/usr/bin/env bash
set -eu
args=()
for arg in "$@"; do
  case "$arg" in
    --headless*|--no-sandbox|--no-zygote|--hide-scrollbars) ;;
    *) args+=("$arg") ;;
  esac
done
if [[ $OSTYPE == linux* ]]; then
  if [[ -n $DEMO_DISPLAY ]]; then
    export DISPLAY="$DEMO_DISPLAY" XAUTHORITY="$DEMO_XAUTHORITY"
  else
    export WAYLAND_DISPLAY="$DEMO_WAYLAND" XDG_RUNTIME_DIR="$DEMO_RUNTIME"
    args+=(--ozone-platform=wayland)
  fi
fi
exec "$DEMO_CHROME" --no-first-run --no-default-browser-check --disable-sync --disable-extensions \
  --disable-search-engine-choice-screen "${args[@]}"
CHROME
chmod +x "$work/visible-chrome"

cd "$work"
env -i PATH="$PATH" HOME="$work/home" TMPDIR="$work/tmp" SHELL=/bin/bash LANG=en_US.UTF-8 \
  DEMO_CHROME="$binary" CHROMIUM_BIN="$work/visible-chrome" \
  DEMO_DISPLAY="${DISPLAY:-}" DEMO_XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}" \
  DEMO_WAYLAND="${WAYLAND_DISPLAY:-}" DEMO_RUNTIME="${XDG_RUNTIME_DIR:-}" \
  PI_ROAM_BROWSER_TESTS=1 PI_ROAM_KEPT_SERVERS=off PETRUS_PLUGIN="$work/petrus" \
  node --import @earendil-works/pi-roam/v1/testing/register test/demo.mts &
runner=$!
trap 'kill -TERM "$runner" 2>/dev/null || true; wait "$runner" || true; exit 0' INT TERM HUP
wait "$runner"
