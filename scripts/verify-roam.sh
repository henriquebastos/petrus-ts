#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d /tmp/petrus-roam.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home" "$work/tmp"
plugin=${1:-"$work/petrus"}
node scripts/pack-roam.ts "$plugin"
plugin=$(cd "$plugin" && pwd)
bash scripts/upgrade-worker.sh "$work/upgrade"
cd packages/pi-roam
export PATH="$PWD/node_modules/.bin:$PATH"
# Pi exits zero for warnings. Require an empty list of findings as well.
if ! env -i PATH="$PATH" HOME="$work/home" TMPDIR="$work/tmp" LANG=en_US.UTF-8 \
  pi-roam plugin check "$plugin" --json >"$work/findings.json" || [[ $(<"$work/findings.json") != '[]' ]]; then
  echo 'Pi Roam plugin check failed. Expected no findings.' >&2
  cat "$work/findings.json" >&2
  exit 1
fi
echo 'Pi Roam plugin check: no findings'

# Keep the readable report and check the TAP summary from the same run.
env -i PATH="$PATH" HOME="$work/home" TMPDIR="$work/tmp" SHELL=/bin/bash LANG=en_US.UTF-8 \
  CHROMIUM_BIN="${CHROMIUM_BIN:-}" PI_ROAM_BROWSER_TESTS=1 PETRUS_PLUGIN="$plugin" PETRUS_UPGRADE="$work/upgrade/next.ts" \
  node --import @earendil-works/pi-roam/v1/testing/register --test --test-timeout=90000 --test-concurrency=1 \
    --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="$work/tests.tap" 'test/*.test.mts'
if [[ $(grep '^# skipped ' "$work/tests.tap") != '# skipped 0' ||
      $(grep '^# todo ' "$work/tests.tap") != '# todo 0' ]]; then
  echo 'Pi Roam tests must report zero skipped tests and zero TODO tests.' >&2
  exit 1
fi
