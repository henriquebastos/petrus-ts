import type { SetTimer } from "@petrus/host";

/** How a bounded wait ended: with the value, with the promise's error, or when the time ran out. */
export type Bounded<T> =
	| { readonly kind: "value"; readonly value: T }
	| { readonly kind: "error"; readonly error: unknown }
	| { readonly kind: "timeout" };

/** Waits for `promise` at most `timeoutMs`, on the injected timer. The timer is cancelled when the promise ends. */
export function waitAtMost<T>(promise: Promise<T>, setTimer: SetTimer, timeoutMs: number): Promise<Bounded<T>> {
	return new Promise((resolveWait) => {
		const cancel = setTimer(() => {
			resolveWait({ kind: "timeout" });
		}, timeoutMs);
		promise.then(
			(value) => {
				cancel();
				resolveWait({ kind: "value", value });
			},
			(error: unknown) => {
				cancel();
				resolveWait({ kind: "error", error });
			},
		);
	});
}
