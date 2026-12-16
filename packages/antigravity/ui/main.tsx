import { createRoot } from "react-dom/client";
import type { FetchLike } from "../src/ui/api.ts";
import { createControlApi } from "../src/ui/api.ts";
import { ControlPanel } from "../src/ui/control-panel.tsx";
import type { Bridge, OpenEvents } from "../src/ui/seams.ts";
import "@xyflow/react/dist/style.css";
import "@petrus/net-viewer-react/style.css";

/** What Antigravity's sidecar preload (`/preload.js`) defines; a standalone browser defines nothing. */
type Sidecar = {
	readonly fetch?: typeof fetch;
	readonly ui?: Bridge;
};

declare global {
	// eslint-disable-next-line no-restricted-syntax -- only an interface merges into the DOM's `Window` interface.
	interface Window {
		readonly sidecar?: Sidecar;
	}
}

function subscribeEvents(path: string, listener: Parameters<OpenEvents>[1]): () => void {
	const source = new EventSource(path);
	const onMessage = (event: MessageEvent<string>): void => {
		listener.message(event.data);
	};
	const onError = (): void => {
		listener.error();
	};
	source.addEventListener("message", onMessage);
	source.addEventListener("error", onError);
	return () => {
		source.removeEventListener("message", onMessage);
		source.removeEventListener("error", onError);
		source.close();
	};
}

function currentSidecar(): Sidecar {
	return window.sidecar ?? {};
}

function sidecarFetch(): FetchLike {
	const sidecar = currentSidecar();
	const customFetch = sidecar.fetch;
	if (customFetch === undefined) {
		return (url, init) => fetch(url, init);
	}
	return (url, init) => customFetch.call(sidecar, url, init);
}

function sidecarBridge(): Bridge {
	return currentSidecar().ui ?? {};
}

function formatClock(at: number): string {
	return new Date(at).toLocaleTimeString(undefined, {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	});
}

function runInterval(milliseconds: number, tick: () => void): () => void {
	const timerId = window.setInterval(tick, milliseconds);
	return () => {
		window.clearInterval(timerId);
	};
}

function mount(): void {
	const root = document.querySelector("#root");
	if (root === null) {
		throw new Error("The control panel root is missing");
	}
	createRoot(root).render(
		<ControlPanel
			api={createControlApi(sidecarFetch())}
			openEvents={subscribeEvents}
			bridge={sidecarBridge()}
			timer={runInterval}
			clock={formatClock}
		/>,
	);
}

mount();
