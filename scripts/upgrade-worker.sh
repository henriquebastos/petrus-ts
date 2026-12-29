#!/usr/bin/env bash
# Build a second worker from the same checkout. Only the execution version changes.
set -euo pipefail
src=packages/pi-roam
next=$1
mkdir "$next"
cp -R "$src"/{worker,src,worker.ts,plugin.ts,sharing.ts} "$next/"
ln -s "$PWD/$src/node_modules" "$next/node_modules"
node --input-type=module - "$next" <<'JS'
import {readFileSync,writeFileSync} from 'node:fs';
import {bundleFacet} from './scripts/roam-facet.ts';
import {EXECUTION_VERSION} from './packages/pi-roam/worker/execution-version.ts';
const source = process.argv[2];
const file = `${source}/worker/execution-version.ts`;
const input = readFileSync(file, 'utf8');
writeFileSync(file, input.replace(`EXECUTION_VERSION = ${EXECUTION_VERSION};`, `EXECUTION_VERSION = ${EXECUTION_VERSION+1};`));
writeFileSync(`${source}/next.ts`, await bundleFacet(source, 'worker'));
JS
