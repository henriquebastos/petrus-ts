import { useEffect } from "react";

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

/** A text or choice control owns every key. A focused button owns Space, which presses it. */
function ownedByControl(event: KeyboardEvent): boolean {
	const controls = event.key === " " ? "input, select, textarea, button" : "input, select, textarea";
	return event.target instanceof Element && event.target.closest(controls) !== null;
}

function actionOf(event: KeyboardEvent): KeyAction | undefined {
	if (event.metaKey || event.ctrlKey || event.altKey) return undefined;
	return ownedByControl(event) ? undefined : actions.get(event.key);
}

/** Listens on the document, because the viewer fills the page and the canvas does not keep the focus. */
export function useKeys(act: (action: KeyAction) => void): void {
	useEffect(() => {
		function onKey(event: KeyboardEvent): void {
			const action = actionOf(event);
			if (action === undefined) return;
			event.preventDefault();
			act(action);
		}
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("keydown", onKey);
		};
	}, [act]);
}
