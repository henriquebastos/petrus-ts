import type { SetTimer } from "@petrus/host";
import type { Clock } from "@petrus/runtime";

/** Process wall-clock `Clock` for CLI composition roots. */
export const wallClock: Clock = { now: () => Date.now() };

/** Process timer seam for CLI composition roots. */
export const nodeSetTimer: SetTimer = (callback, delayMs) => {
	const timer = setTimeout(callback, delayMs);
	return () => {
		clearTimeout(timer);
	};
};

/** Reads the value following `--<name>` in `argv`, or `undefined` when absent. */
export function readFlag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(`--${name}`);
	return index === -1 ? undefined : argv[index + 1];
}

/** Picks the first defined string from `values`, defaulting to `fallback`. */
export function firstDefined(values: readonly (string | undefined)[], fallback: string): string {
	return values.find((value) => value !== undefined) ?? fallback;
}

/** Resolves the Petrus daemon socket path from `--socket`, `PETRUS_SOCKET`, or `.petrus/petrus.sock`. */
export function resolveSocketPath(argv: readonly string[]): string {
	return firstDefined([readFlag(argv, "socket"), process.env.PETRUS_SOCKET], ".petrus/petrus.sock");
}
