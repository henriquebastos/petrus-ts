import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { repoRoot } from "./tools.ts";

const deploy = "scripts/deploy-roam.sh";
const verify = `set -euo pipefail
[[ $# == 1 && $1 == "$HOME/.local/share/petrus/.deploy/petrus" ]]
mkdir "$1"
printf 'henriquebastos.petrus\\n' > "$1/.petrus-roam"
printf '{"name":"henriquebastos.petrus"}\\n' > "$1/plugin.json"
printf '%s' "$BUILD" > "$1/worker.ts"
ln "$1/worker.ts" "$HOME/$BUILD"
if [[ $BUILD == failed ]]; then exit 23; fi
if [[ $BUILD == concurrent ]]; then
  BUILD=nested bash scripts/deploy-roam.sh deploy && exit 24
  bash scripts/deploy-roam.sh rollback && exit 25
fi
exit 0
`;

function setup(): {
	readonly home: string;
	readonly root: string;
	readonly current: string;
	readonly previous: string;
} {
	const home = mkdtempSync(join(tmpdir(), "roam home-"));
	onTestFinished(() => {
		rmSync(home, { recursive: true, force: true });
	});
	mkdirSync(join(home, "scripts"));
	copyFileSync(join(repoRoot, deploy), join(home, deploy));
	writeFileSync(join(home, "scripts/verify-roam.sh"), verify);
	const root = join(home, ".local/share/petrus");
	return { home, root, current: join(root, "current"), previous: join(root, "previous") };
}

function run(home: string, command: string, build = ""): number | null {
	const result = spawnSync("bash", [deploy, command], {
		cwd: home,
		env: { HOME: home, BUILD: build, PATH: `${home}/scripts:/usr/bin:/bin` },
		encoding: "utf8",
	});
	expect(result.error, result.stderr).toBeUndefined();
	return result.status;
}

function worker(folder: string): string {
	return readFileSync(join(folder, "worker.ts"), "utf8");
}

test("deploy promotes the verified folder and rollback swaps the last two builds without verification", () => {
	const { home, current, previous } = setup();
	expect(run(home, "deploy", "first")).toBe(0);
	expect(lstatSync(current).isDirectory()).toBe(true);
	expect(lstatSync(join(current, "worker.ts")).ino).toBe(lstatSync(join(home, "first")).ino);
	expect(run(home, "rollback")).toBe(1);
	expect(worker(current)).toBe("first");
	expect(run(home, "deploy", "second")).toBe(0);
	expect(run(home, "deploy", "third")).toBe(0);
	rmSync(join(home, "scripts/verify-roam.sh"));
	expect(run(home, "rollback")).toBe(0);
	expect(worker(current)).toBe("second");
	expect(worker(previous)).toBe("third");
});

test("failed verification preserves both builds and releases the deployment lock", () => {
	const { home, current, previous } = setup();
	expect(run(home, "deploy", "first")).toBe(0);
	expect(run(home, "deploy", "second")).toBe(0);
	expect(run(home, "deploy", "failed")).toBe(23);
	expect(worker(current)).toBe("second");
	expect(worker(previous)).toBe("first");
	expect(run(home, "rollback")).toBe(0);
	expect(worker(current)).toBe("first");
});

test("a failed promotion restores the current folder and keeps the rollback build", () => {
	const { home, current, previous } = setup();
	expect(run(home, "deploy", "first")).toBe(0);
	expect(run(home, "deploy", "second")).toBe(0);
	writeFileSync(
		join(home, "scripts/mv"),
		`#!/bin/bash
if [[ $1 == */.deploy/petrus ]]; then exit 27; fi
exec /bin/mv "$@"
`,
		{ mode: 0o700 },
	);
	expect(run(home, "deploy", "third")).toBe(27);
	expect(worker(current)).toBe("second");
	expect(worker(previous)).toBe("first");
});

test("verification excludes concurrent deploy and rollback", () => {
	const { home, current, previous } = setup();
	expect(run(home, "deploy", "first")).toBe(0);
	expect(run(home, "deploy", "second")).toBe(0);
	expect(run(home, "deploy", "concurrent")).toBe(0);
	expect(existsSync(join(home, "nested"))).toBe(false);
	expect(worker(current)).toBe("concurrent");
	expect(worker(previous)).toBe("second");
});

test("deploy and rollback refuse foreign folders and preserve extra files in managed folders", () => {
	const { home, current, previous } = setup();
	expect(run(home, "deploy", "first")).toBe(0);
	expect(run(home, "deploy", "second")).toBe(0);
	const extra = join(previous, ".notes");
	writeFileSync(extra, "keep this");
	expect(run(home, "deploy", "third")).toBe(1);
	expect(readFileSync(extra, "utf8")).toBe("keep this");
	rmSync(extra);
	rmSync(join(current, ".petrus-roam"));
	expect(run(home, "rollback")).toBe(1);
	expect(run(home, "deploy", "fourth")).toBe(1);
	expect(worker(current)).toBe("second");
	expect(worker(previous)).toBe("first");
});

test("deploy refuses symbolic links in the destination path, build and ownership marker", () => {
	const { home, root, current, previous } = setup();
	const local = join(home, ".local");
	symlinkSync(home, local);
	expect(run(home, "deploy", "redirected")).toBe(1);
	expect(existsSync(root)).toBe(false);
	rmSync(local);
	expect(run(home, "deploy", "first")).toBe(0);
	symlinkSync(current, previous);
	expect(run(home, "deploy", "linked")).toBe(1);
	expect(lstatSync(previous).isSymbolicLink()).toBe(true);
	rmSync(previous);
	const marker = join(current, ".petrus-roam");
	rmSync(marker);
	writeFileSync(join(home, "marker"), "henriquebastos.petrus\n");
	symlinkSync(join(home, "marker"), marker);
	expect(run(home, "deploy", "forged")).toBe(1);
	expect(worker(current)).toBe("first");
});
