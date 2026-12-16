import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { arr, compile, int, obj, str } from "@earendil-works/pi-schema";
import type { StopHookAlert } from "./stop-hook.ts";

const alertLine = compile(
	obj({ at: int(), conversationId: str(), operationIds: arr(str()), reason: str() }, { open: true }),
);

/** The most alerts the Control Panel shows: the newest ones. */
const MAX_ALERTS = 50;

/**
 * A file of Stop-hook alerts, one JSON object per line. The hook process appends; the sidecar reads. A line that
 * does not parse is skipped, so a torn write after a crash loses one alert and never the file.
 */
export type AlertLog = {
	readonly append: (alert: StopHookAlert) => Promise<void>;
	readonly read: () => Promise<readonly StopHookAlert[]>;
};

/** Opens the alert log at `path`; the file and its directory are created on the first append. */
export function openAlertLog(path: string): AlertLog {
	return {
		append: async (alert) => {
			await mkdir(dirname(path), { recursive: true });
			await appendFile(path, `${JSON.stringify(alert)}\n`, "utf8");
		},
		read: async () => {
			const text = await readFile(path, "utf8").catch(() => "");
			return text
				.split("\n")
				.flatMap((line) => alertOf(line))
				.slice(-MAX_ALERTS);
		},
	};
}

function alertOf(line: string): readonly StopHookAlert[] {
	try {
		const parsed = alertLine.validate(JSON.parse(line));
		return parsed.ok ? [parsed.value] : [];
	} catch {
		return [];
	}
}
