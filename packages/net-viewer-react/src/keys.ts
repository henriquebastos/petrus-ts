import { useEffect, useRef } from "react";

/** What a key asks of the viewer. */
export type KeyAction = "back" | "forward" | "first" | "last" | "play" | "live";

const actions: ReadonlyMap<string, KeyAction> = new Map([
	["[", "back"],
	["]", "forward"],
	["{", "first"],
	["}", "last"],
	[" ", "play"],
	["l", "live"],
]);

/**
 * A text or choice control owns every key. Space also belongs to a focused summary, whose details it opens and
 * closes, and to a focused button that it presses: a disabled button owns nothing.
 */
function ownedByControl(event: KeyboardEvent): boolean {
	const controls =
		event.key === " " ? "input, select, textarea, summary, button:not(:disabled)" : "input, select, textarea";
	return event.target instanceof Element && event.target.closest(controls) !== null;
}

/**
 * The keys that some keyboards type only with a modifier: AltGr, which a browser on Windows reports as Ctrl and
 * Alt together, or Option. The key that the event names decides, so these act with that modifier too.
 */
const typedWithAlt: ReadonlySet<string> = new Set(["[", "]", "{", "}"]);

/** A chord with Meta, or with Ctrl alone, is the browser's. So is one with Alt, but for a key that Alt may type. */
function isChord(event: KeyboardEvent): boolean {
	if (event.metaKey) return true;
	return event.altKey ? !typedWithAlt.has(event.key) : event.ctrlKey;
}

function actionOf(event: KeyboardEvent): KeyAction | undefined {
	return isChord(event) || ownedByControl(event) ? undefined : actions.get(event.key);
}

/**
 * Listens on the document, because the viewer fills the page and the canvas does not keep the focus.
 * The listener is attached once and calls the `act` of the last render, so a caller may pass a new function each time.
 */
export function useKeys(act: (action: KeyAction) => void): void {
	const latest = useRef(act);
	useEffect(() => {
		latest.current = act;
	});
	useEffect(() => {
		function onKey(event: KeyboardEvent): void {
			const action = actionOf(event);
			if (action === undefined) return;
			event.preventDefault();
			latest.current(action);
		}
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("keydown", onKey);
		};
	}, []);
}
