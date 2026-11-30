import { createRoot } from "react-dom/client";
import type { LiveSource } from "./app.tsx";
import { App } from "./app.tsx";
import "@xyflow/react/dist/style.css";
import "@petrus/net-viewer-react/style.css";

/**
 * The feed of the host that serves this page, at the path that `src/view-server.ts` answers with the feed. The
 * browser connects again by itself after a lost connection, as after a restart of the host; each connection
 * starts with a snapshot. It gives up after an answer that is no event stream, and then only a new source helps.
 */
const open: LiveSource = (listener) => {
	const events = new EventSource("./events");
	events.onmessage = (event: MessageEvent<string>) => {
		listener.message(event.data);
	};
	events.onerror = () => {
		listener.error();
	};
	return () => {
		events.close();
	};
};

const container = document.getElementById("root");
if (container === null) throw new Error("The viewer root is missing");
/** The host's clock counts milliseconds: a time of it is shown as the time of day here, as `HH:MM:SS`. */
const timeOfDay = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hourCycle: "h23",
});

createRoot(container).render(
	<App
		open={open}
		timer={(milliseconds, tick) => {
			const handle = setInterval(tick, milliseconds);
			return () => {
				clearInterval(handle);
			};
		}}
		clock={(at) => timeOfDay.format(at)}
	/>,
);
