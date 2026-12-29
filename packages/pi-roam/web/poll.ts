import { useEffect, useEffectEvent, useState } from "react";

type Readout<T> =
	| { readonly kind: "loading" }
	| { readonly kind: "failed"; readonly error: string }
	| { readonly kind: "ready"; readonly value: T };

/** One request at a time per mounted reader. The run key changes the reader on selection. */
export function usePoll<T>(
	read: (signal: AbortSignal) => Promise<string>,
	parse: (text: string) => T,
	delay: (value: T) => number,
): Readout<T> {
	const [state, setState] = useState<Readout<T>>({ kind: "loading" });
	const fetchText = useEffectEvent(read);
	useEffect(() => {
		const control = new AbortController();
		const { signal } = control;
		let timer: number;
		let previous: string | undefined;
		let interval = 4000;
		async function poll(): Promise<void> {
			try {
				const text = await fetchText(signal);
				if (signal.aborted) return;
				if (text !== previous) {
					const value = parse(text);
					interval = delay(value);
					previous = text;
					setState({ kind: "ready", value });
				}
			} catch (error) {
				if (signal.aborted) return;
				previous = undefined;
				setState({ kind: "failed", error: failureMessage(error) });
			}
			timer = window.setTimeout(() => {
				void poll();
			}, interval);
		}
		void poll();
		return () => {
			control.abort();
			window.clearTimeout(timer);
		};
	}, [parse, delay]);
	return state;
}

/** Convert a refused method or a malformed reply to text for the person. */
export function failureMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
