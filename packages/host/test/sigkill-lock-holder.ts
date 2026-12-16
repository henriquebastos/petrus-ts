import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openHostStorage } from "../src/index.ts";

/** Absolute path to this child-process lock holder helper, imported by the SIGKILL recovery test. */
export const SIGKILL_LOCK_HOLDER_PATH: string = import.meta.filename;

async function main(): Promise<void> {
	const sqlitePath = process.argv[2];
	if (sqlitePath === undefined || sqlitePath === "") {
		process.exit(2);
	}
	const opened = await openHostStorage({ sqlitePath }, BACKGROUND_CONTEXT);
	process.stdout.write(`LOCKED:${opened.lockName}\n`);
	// Stay alive holding the SQLite lock until killed with SIGKILL by the parent test.
	await new Promise(() => undefined);
}

if (import.meta.main) {
	await main();
}
